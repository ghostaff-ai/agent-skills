// What scripts/smooth/measure.js does to a device: it can wipe an app's data, so
// each case pins when it may. The device is a fake that records what it is asked.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const MEASURE = require.resolve('../smooth/measure.js');
const { problemsOf } = require('../smooth/config.js');
const { availableMb, createDevice, inBatches, install, memoryProblem, pidOf, playAll, playsOf, prepareAndroid, readyAt, recordSteps, sidesOf, signIn } = require(MEASURE);

const PKG = 'com.example.app';
const EMULATOR = 'emulator-5554';
const PHONE = '192.0.2.7:5555';
const config = (login = { flow: 'login.yaml', signedOut: 'email' }) => ({ package: PKG, reversePorts: [54321], login });
const ana = { as: { EMAIL: 'ana@example.com' }, open: [{ waitFor: 'home' }] };
const luis = { ...ana, as: { EMAIL: 'luis@example.com' } };

/** A device that keeps the mark `signIn` leaves on it, showing `shows` once the app opens. */
const fakeDevice = (shows = 'home', { prompt = false } = {}) => {
  const calls = [];
  let mark = '';
  return {
    calls,
    acceptLocationPrompt: () => prompt,
    adb: (args) => { calls.push(args.join(' ')); return ''; },
    shell: (command) => {
      calls.push(command);
      mark = command.match(/^echo (\w+) >/)?.[1] ?? mark;
      return command.startsWith('cat ') ? `${mark}\n` : '';
    },
    findAny: (ids) => { assert.ok(ids.includes(shows)); return shows; },
  };
};
/** Signs in and returns what Maestro was given, or null when it was not called. */
const signInWith = (device, { serial = EMULATOR, login, flow = ana, status = 0 } = {}) => {
  let played = null;
  let asked = 0;
  device.calls.length = 0;
  signIn(device, serial, config(login), flow, (_, args) => {
    played = args;
    asked += 1;
    return { status: typeof status === 'function' ? status(asked) : status, stdout: 'no such button' };
  });
  return played;
};
const cleared = (device) => device.calls.includes(`pm clear ${PKG}`);

test('a device nobody marked is cleared and signed in, and then the session is kept', () => {
  const device = fakeDevice();
  assert.ok(signInWith(device));
  assert.ok(cleared(device));
  assert.ok(device.calls.includes('reverse tcp:54321 tcp:54321'));
  assert.equal(signInWith(device), null);
  assert.ok(!cleared(device));
});

test('a session of somebody else, or of another server, is never reused', () => {
  const env = (SERVER) => ({ flow: 'login.yaml', signedOut: 'email', env: { SERVER } });
  const device = fakeDevice();
  signInWith(device, { login: env('one') });
  assert.ok(signInWith(device, { login: env('one'), flow: luis }));
  assert.ok(cleared(device));
  assert.ok(signInWith(device, { login: env('two'), flow: luis }));
  assert.ok(cleared(device));
});

test('our own session that ended signs in again without clearing', () => {
  const device = fakeDevice('email');
  signInWith(device);
  assert.ok(signInWith(device));
  assert.ok(!cleared(device));
});

test('an app with no signed-out screen signs in from clear every time', () => {
  const device = fakeDevice();
  const login = { flow: 'login.yaml' };
  signInWith(device, { login });
  assert.ok(signInWith(device, { login }));
  assert.ok(cleared(device));
});

test('a real phone is refused before anything on it is cleared', () => {
  const device = fakeDevice();
  assert.throws(() => signInWith(device, { serial: PHONE }), /real phone/);
  assert.ok(!cleared(device));
});

test('an app with no sign-in only gets its ports', () => {
  const device = fakeDevice();
  assert.equal(signInWith(device, { login: null, serial: PHONE }), null);
  assert.ok(device.calls.includes('reverse tcp:54321 tcp:54321'));
  assert.ok(!cleared(device));
});

test('the sign-in flow gets the app, the login values and the person, who wins', () => {
  const login = { flow: 'login.yaml', env: { PASSWORD: 'test', EMAIL: 'default@example.com' } };
  const args = signInWith(fakeDevice(), { login });
  assert.deepEqual(args.filter((_, i) => args[i - 1] === '-e'), [`APP_ID=${PKG}`, 'PASSWORD=test', 'EMAIL=ana@example.com']);
});

test('a sign-in that failed says why and leaves no mark', () => {
  const device = fakeDevice();
  assert.throws(() => signInWith(device, { status: 1 }), /no such button/);
  assert.ok(signInWith(device), 'the next run signs in again');
  assert.ok(cleared(device));
});

test('only another signing key, and only on an emulator, uninstalls the app', () => {
  const installing = (serial, stderr) => {
    const calls = [];
    const adb = (args) => {
      calls.push(args[0]);
      if (args[1] === '-r' && stderr) throw Object.assign(new Error('adb failed'), { stdout: '', stderr });
    };
    let failed = false;
    try { install({ adb }, serial, PKG, 'a.apk'); } catch { failed = true; }
    return { calls, failed };
  };
  const otherKey = 'Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE: signatures do not match]';
  assert.deepEqual(installing(EMULATOR), { calls: ['install'], failed: false });
  assert.deepEqual(installing(EMULATOR, otherKey), { calls: ['install', 'uninstall', 'install'], failed: false });
  assert.deepEqual(installing(PHONE, otherKey), { calls: ['install'], failed: true });
  assert.deepEqual(installing(EMULATOR, 'INSTALL_FAILED_INSUFFICIENT_STORAGE'), { calls: ['install'], failed: true });
});

test('a sign-in the location prompt covered is done again, once', () => {
  const marked = (status) => {
    const device = fakeDevice('home', { prompt: true });
    signInWith(device, { status });
    return device.calls.some((call) => call.startsWith('echo '));
  };
  assert.ok(marked((time) => (time === 1 ? 1 : 0)));
  assert.throws(() => marked(1), /no such button/);
});

test('the location prompt is accepted only when it is up', () => {
  const taps = [];
  const deviceShowing = (xml) => createDevice(EMULATOR, PKG, (_, args) => {
    const command = args.at(-1);
    if (command === 'wm size') return 'Physical size: 1000x2000\n';
    if (command.startsWith('input tap')) taps.push(command);
    return command.startsWith('cat ') ? xml : '';
  });
  assert.equal(deviceShowing('<node text="Sign in" bounds="[0,0][10,10]" />').acceptLocationPrompt(), false);
  assert.deepEqual(taps, []);
  assert.equal(deviceShowing('<node text="Turn on" bounds="[100,200][300,260]" />').acceptLocationPrompt(), true);
  assert.deepEqual(taps, ['input tap 200 230']);
});

test('an install says whether the app\'s data went with it', () => {
  const adb = (fails) => (args) => { if (fails && args[1] === '-r') throw Object.assign(new Error('adb'), { stdout: '', stderr: 'INSTALL_FAILED_UPDATE_INCOMPATIBLE' }); };
  assert.equal(install({ adb: adb(false) }, EMULATOR, PKG, 'a.apk'), false);
  assert.equal(install({ adb: adb(true) }, EMULATOR, PKG, 'a.apk'), true);
});

// ----- two builds in turns -----

test('the plays go before, after, before, after, one speed and then the other', () => {
  const order = playsOf(['fast', 'slow'], 2, ['before', 'after']).map(({ speed, side, play }) => `${side} ${speed}-${play}`);
  assert.deepEqual(order, ['before fast-1', 'after fast-1', 'before fast-2', 'after fast-2', 'before slow-1', 'after slow-1', 'before slow-2', 'after slow-2']);
  assert.equal(playsOf(['fast'], 5, ['only']).length, 5);
});

test('the recordings are read a few at a time, and come back in the order they were played', async () => {
  let reading = 0;
  let most = 0;
  const read = async (n) => {
    most = Math.max(most, (reading += 1));
    await new Promise((resolve) => setTimeout(resolve, 5 - n));
    reading -= 1;
    return n * 10;
  };
  assert.deepEqual(await inBatches([1, 2, 3, 4, 5], 2, read), [10, 20, 30, 40, 50]);
  assert.equal(most, 2);
});

test('one build goes where it was asked, two go to before and after, and half a pair is refused', () => {
  assert.deepEqual(sidesOf({ apk: 'a.apk', out: 'dir' }, false), [{ name: null, build: 'a.apk', out: 'dir' }]);
  assert.deepEqual(sidesOf({ before: 'a.apk', after: 'b.apk', out: 'dir' }, false).map(({ name, build, out }) => [name, build, out]), [['before', 'a.apk', 'dir/before'], ['after', 'b.apk', 'dir/after']]);
  assert.deepEqual(sidesOf({ app: 'app', before: 'js-a', after: 'js-b', out: 'dir' }, true).map(({ build }) => build), ['js-a', 'js-b']);
  assert.deepEqual(sidesOf({ app: 'app', js: 'js-a', out: 'dir' }, true)[0].build, 'js-a');
  assert.throws(() => sidesOf({ before: 'a.apk', out: 'dir' }, false), /go together/);
  assert.throws(() => sidesOf({ apk: 'c.apk', before: 'a.apk', after: 'b.apk', out: 'dir' }, false), /leave --apk out/);
  assert.deepEqual(sidesOf({ out: 'dir' }, false), []);
});

/** An Android session whose tools only write down what they were asked. */
const session = ({ flow = ana, wipes = [], release = () => true } = {}) => {
  const calls = [];
  const tools = {
    isRelease: release,
    createDevice: () => { calls.push('reader'); return {}; },
    install: (_, __, ___, apk) => { calls.push(`install ${apk}`); return wipes.includes(apk); },
    signIn: () => calls.push('sign in'),
    rehearse: () => calls.push('rehearse'),
  };
  return { calls, ...prepareAndroid({ serial: EMULATOR, config: config(), flow }, tools) };
};

test('in turns each build is installed again for its play, and signed in once: an install over another keeps the session', () => {
  const { calls, use } = session();
  ['a.apk', 'b.apk', 'a.apk', 'b.apk'].forEach((apk) => use(apk, true));
  assert.deepEqual(calls, ['reader', 'install a.apk', 'sign in', 'reader', 'install b.apk', 'install a.apk', 'install b.apk']);
});

test('one build alone is installed once, and against itself once per play', () => {
  const alone = session();
  ['a.apk', 'a.apk', 'a.apk'].forEach((apk) => alone.use(apk, false));
  assert.deepEqual(alone.calls, ['reader', 'install a.apk', 'sign in']);
  const itself = session();
  ['a.apk', 'a.apk'].forEach((apk) => itself.use(apk, true));
  assert.deepEqual(itself.calls, ['reader', 'install a.apk', 'sign in', 'install a.apk']);
});

test('a build signed with another key took the session with it, so it signs in again', () => {
  const { calls, use } = session({ wipes: ['b.apk'] });
  ['a.apk', 'b.apk', 'a.apk'].forEach((apk) => use(apk, true));
  assert.deepEqual(calls.filter((call) => call === 'sign in').length, 2);
});

test('a screen that never rests is learnt once per build, and a dev client is refused before anything is installed', () => {
  const { calls, use } = session({ flow: { ...ana, neverRests: true } });
  ['a.apk', 'b.apk', 'a.apk'].forEach((apk) => use(apk, true));
  assert.equal(calls.filter((call) => call === 'rehearse').length, 2);
  const dev = session({ release: () => false });
  assert.throws(() => dev.use('dev.apk'), /dev client/);
  assert.deepEqual(dev.calls, []);
});

// ----- one play -----

test('a step is ready when the last screen it opened said so, inside the step, in the words the config gives', () => {
  const line = (time, event) => `     ${time}  4242  4300 I ReactNativeJS: [PERF] {"event":"screen.${event}","duration_ms":3}`;
  const log = ['--------- beginning of main', line('9.900', 'ready'), line('10.200', 'rendered'), line('10.400', 'ready'), line('10.900', 'ready'), line('13.000', 'ready')].join('\n');
  assert.equal(readyAt(log, '"event":"screen.ready"', 10, 12), 10.9);
  assert.equal(readyAt(log, '"event":"screen.ready"', 11, 12), null);
  assert.equal(readyAt(log, 'screen.shown', 10, 12), null);
});

/** An app that is up and says it is ready at 10.5, on a device whose clock reads 10 and then 12. */
const playing = (serial, { su = true, speed = 'fast', ready = { match: 'screen.ready' } } = {}) => {
  const calls = [];
  const clock = ['10.00 1', '12.00 1'];
  const out = mkdtempSync(path.join(os.tmpdir(), 'smooth-steps-'));
  const device = {
    serial,
    prepare: () => 'input tap 1 1',
    adb: () => '',
    shell: (command) => {
      calls.push(command);
      if (command.startsWith('cat /proc/uptime')) return clock.shift();
      if (command.startsWith('pidof')) return '4242\n';
      if (command.includes('top-app')) return '12\n';
      if (command.startsWith('su 0')) return su ? 'asked\n' : 'su: not found\n';
      if (command.startsWith('logcat -d')) return '  10.500  4242  4300 I ReactNativeJS: [PERF] {"event":"screen.ready"}';
      return command.startsWith('dumpsys') ? 'TOTAL PSS: 2048  Java Heap: 1024  Views: 7' : '';
    },
  };
  recordSteps(device, { package: PKG, ready }, { steps: [{ name: 'open', do: { tap: 'x' }, seconds: 0 }] }, out, speed);
  const steps = JSON.parse(readFileSync(path.join(out, 'steps.json'), 'utf8'));
  rmSync(out, { recursive: true });
  return { calls, steps };
};

test('a step is written down with when its screen was ready, from a log that holds only this play', () => {
  const { calls, steps } = playing(EMULATOR);
  assert.deepEqual(steps, [{ name: 'open', pid: 4242, start: 10, end: 12, memoryMb: 2, javaMb: 1, views: 7, readyAt: 10.5 }]);
  const at = (start) => calls.findIndex((call) => call.startsWith(start));
  assert.ok(at('logcat -c') >= 0 && at('logcat -c') < at('cat /proc/uptime'));
  assert.match(calls[at('logcat -d')], /-v monotonic -s ReactNativeJS:I/, 'the clock the steps are timed with');
  assert.match(playing(EMULATOR, { ready: { match: 'screen.ready', tag: 'MyApp' } }).calls.find((call) => call.startsWith('logcat -d')), /-s MyApp:I/);
});

test('an app that says nothing about its screens has no wait, and its log is left alone', () => {
  const { calls, steps } = playing(EMULATOR, { ready: null });
  assert.equal(steps[0].readyAt, null);
  assert.ok(!calls.some((call) => call.startsWith('logcat')));
});

test('only the slow play slows the phone, before the step\'s clock starts', () => {
  const slowed = ({ calls }) => calls.findIndex((call) => call.includes('top-app'));
  assert.equal(slowed(playing(EMULATOR)), -1);
  const slow = playing(EMULATOR, { speed: 'slow' });
  assert.ok(slowed(slow) >= 0 && slowed(slow) < slow.calls.findIndex((call) => call.startsWith('cat /proc/uptime')));
});

test('memory is read after a clean-up on an emulator, and a real phone is never sent a signal', () => {
  const { calls } = playing(EMULATOR);
  const cleaned = calls.findIndex((call) => call.startsWith(`su 0 kill -10 $(pidof ${PKG})`));
  assert.ok(cleaned >= 0 && cleaned < calls.findIndex((call) => call.startsWith('dumpsys meminfo')));
  assert.ok(!playing(PHONE).calls.some((call) => /kill/.test(call)));
  assert.throws(() => playing(EMULATOR, { su: false }), /memory clean-up/);
});

test('each action becomes its command, and launch opens the app from closed', () => {
  const xml = '<node resource-id="tab" bounds="[100,200][300,260]" />';
  const { prepare } = createDevice(EMULATOR, PKG, (_, args) => {
    const command = args.at(-1);
    if (command === 'wm size') return 'Physical size: 1000x2000\n';
    return command.startsWith('cat ') ? xml : '';
  });
  assert.match(prepare({ launch: true }), new RegExp(`^am force-stop ${PKG}; monkey -p ${PKG} `));
  assert.equal(prepare({ tap: 'tab' }), 'input tap 200 230');
  assert.equal(prepare({ key: 'KEYCODE_HOME' }), 'input keyevent KEYCODE_HOME');
  assert.match(prepare({ link: 'app://x' }), new RegExp(`-d 'app://x' ${PKG}`));
  assert.equal(prepare({ scroll: 2 }).match(/input swipe 500 1500 500 600/g).length, 2);
  assert.equal(prepare({ scroll: -2 }).match(/input swipe 500 600 500 1500/g).length, 2, 'negative goes up');
  assert.equal(prepare({ swipe: { on: 'tab', times: 3 } }).match(/input swipe 850 230 150 230/g).length, 3);
  assert.throws(() => prepare({ fly: 1 }), /Unknown action/);
});

test('an app that is gone at the end of a step stops the run and names the step', () => {
  assert.equal(pidOf({ shell: () => '4242 4300\n' }, PKG, 'open'), 4242);
  assert.throws(() => pidOf({ shell: () => '\n' }, PKG, 'open'), /open: .*not running/);
});

test('a testID that never shows says why: a hang, or a screen that never rests', () => {
  const deviceWhere = (dump) => createDevice(EMULATOR, PKG, (_, args) => {
    const command = args.at(-1);
    if (command === 'wm size') return 'Physical size: 1000x2000\n';
    if (command.includes('uiautomator')) return dump;
    return command.startsWith('top ') ? ' 1 main\n\n\n 100 mqt_v_js\n' : '';
  });
  assert.throws(() => deviceWhere('dumped').findAny(['tab'], 0), /tab appeared[^]*busiest threads[^]*100 mqt_v_js/);
  assert.throws(() => deviceWhere('ERROR: could not get idle state.').findAny(['tab'], 0), /never stops moving/);
});

test('on a screen that never rests a tap goes where it was seen with the animations off, and nowhere else', () => {
  let moving = false;
  const device = createDevice(EMULATOR, PKG, (_, args) => {
    const command = args.at(-1);
    if (command === 'wm size') return 'Physical size: 1000x2000\n';
    if (command.includes('uiautomator')) return moving ? 'ERROR: could not get idle state.' : 'dumped';
    return command.startsWith('cat ') ? '<node resource-id="tab" bounds="[100,200][300,260]" />' : '';
  });
  device.prepare({ tap: 'tab' }, 'open');
  moving = true;
  assert.equal(device.prepare({ tap: 'tab' }, 'open'), 'input tap 200 230');
  assert.throws(() => device.prepare({ tap: 'tab' }, 'back', 0), /never stops moving[^]*neverRests/);
});

test('why reads an Android recording with its analyser and a Simulator\'s with its own, and refuses a step that is not there', (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'smooth-why-'));
  t.after(() => rmSync(dir, { recursive: true }));
  mkdirSync(path.join(dir, 'bin'));
  writeFileSync(path.join(dir, 'bin/uvx'), `#!/bin/sh\necho "$@" > '${dir}/args'\ncat > '${dir}/stdin'\n`, { mode: 0o755 });
  const steps = [{ name: 'open', pid: 1, start: 0, end: 1 }];
  writeFileSync(path.join(dir, 'steps.json'), JSON.stringify(steps));
  const why = (step) => spawnSync(process.execPath, [MEASURE, 'why', dir, step], {
    encoding: 'utf8', env: { ...process.env, PATH: `${dir}/bin:${process.env.PATH}` },
  });
  assert.match(why('opne').stderr, /No step "opne" in /, 'no Android trace: the Simulator reader answers');
  writeFileSync(path.join(dir, 'trace.pftrace'), '');
  assert.equal(why('open').status, 0);
  assert.ok(readFileSync(path.join(dir, 'args'), 'utf8').trim().endsWith(`why ${dir}/trace.pftrace open`));
  assert.deepEqual(JSON.parse(readFileSync(path.join(dir, 'stdin'), 'utf8')), steps);
  const refused = why('opne');
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /No step "opne": open/);
});

test('compare reads the noise check kept beside the two, wants five plays, and takes three only by name', (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'smooth-compare-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const result = (name, lateFrames) => {
    mkdirSync(path.join(dir, name), { recursive: true });
    writeFileSync(path.join(dir, name, 'result.json'), JSON.stringify({ flow: 'f', device: 'd', sitting: 'one', loads: lateFrames.map(() => 0.1), steps: [{ name: 's', lateFrames }] }));
    return path.join(dir, name);
  };
  const compare = (...args) => spawnSync(process.execPath, [MEASURE, 'compare', ...args], { encoding: 'utf8' });
  const [before, after] = [result('before', [40, 44, 50, 41, 47]), result('after', [1, 2, 1, 2, 1])];
  assert.match(compare(before, after).stdout, /s +44→1 \+[^]*No noise check beside these/);
  mkdirSync(path.join(dir, 'noise'));
  writeFileSync(path.join(dir, 'noise/noise.json'), JSON.stringify({ flow: 'f', device: 'd', loud: ['lateFrames'], gaps: {} }));
  assert.match(compare(before, after).stdout, /s +44→1 \?[^]*late frames not judged/);
  assert.match(compare(before, after, '--noise', path.join(dir, 'nowhere')).stderr, /No noise check in /);
  const [inTurns, itsAfter] = [result('fix-1/before', [40, 44, 50, 41, 47]), result('fix-1/after', [1, 2, 1, 2, 1])];
  assert.match(compare(inTurns, itsAfter).stdout, /late frames not judged/, 'the check beside the folder of a pair');
  rmSync(path.join(dir, 'noise'), { recursive: true });
  const [old, older] = [result('old/before', [40, 44, 50]), result('old/after', [1, 2, 1])];
  assert.match(compare(old, older).stderr, /Fewer than 5 plays[^]*--runs 3/);
  assert.match(compare(old, older, '--runs', '3').stdout, /s +44→1 \+[^]*one time in ten/);
});

// ----- memory: free at the boot is not free an hour later -----

test('the memory the computer can still give is read, and where nothing says it is not guessed', () => {
  assert.equal(availableMb(() => 'MemTotal:       31932516 kB\nMemFree:  100 kB\nMemAvailable:   16737260 kB\n'), 16345);
  assert.equal(availableMb(() => 'Pages free: 1234.'), null);
  assert.equal(availableMb(() => { throw new Error('ENOENT'); }), null);
});

test('a play starts only over the floor, which the config sets and 0 turns off', () => {
  assert.equal(memoryProblem(undefined, 4096), null);
  assert.match(memoryProblem(undefined, 4095), /4095 MB of memory available, under the floor of 4096 MB/);
  assert.match(memoryProblem(8000, 7000), /under the floor of 8000 MB/);
  assert.equal(memoryProblem(0, 10), null);
  assert.equal(memoryProblem(4096, null), null, 'a computer that cannot say is not stopped');
  for (const wrong of [null, false, '', '4096', -1, NaN]) assert.throws(() => memoryProblem(wrong, 100), /must be a number of MB/, `${JSON.stringify(wrong)} is not «off»`);
  assert.match(memoryProblem(4096, 100), /stop the ones you started/, 'it says whose the rest is');
});

const sitting = (available) => {
  const did = [];
  let looks = 0;
  const fake = {
    use: (build, again) => did.push(`use ${build}${again ? ' again' : ''}`),
    play: async (dir, speed) => { did.push(`play ${path.basename(dir)}`); return { dir, speed }; },
    stop: () => did.push('stop'),
  };
  const short = (floorMb) => memoryProblem(floorMb, available[Math.min(looks++, available.length - 1)]);
  return { did, fake, short };
};
const pair = [{ name: 'before', build: 'a.apk', out: 'out/before' }, { name: 'after', build: 'b.apk', out: 'out/after' }];

test('with memory to spare every play is played in its order, and the session is let go at the end', async () => {
  const { did, fake, short } = sitting([9000]);
  const taken = await playAll(playsOf(['fast'], 2, pair), fake, { plays: 2, both: true, short, log: () => {} });
  assert.deepEqual(did, ['use a.apk again', 'play fast-1', 'use b.apk again', 'play fast-1', 'use a.apk again', 'play fast-2', 'use b.apk again', 'play fast-2', 'stop']);
  assert.deepEqual(taken.map(({ side, speed }) => [side.name, speed]), [['before', 'fast'], ['after', 'fast'], ['before', 'fast'], ['after', 'fast']]);
});

test('memory that runs short halfway stops before the next play, with nothing more installed and the session let go', async () => {
  const { did, fake, short } = sitting([9000, 9000, 3000]);
  await assert.rejects(playAll(playsOf(['fast'], 2, pair), fake, { plays: 2, both: true, floorMb: 4096, short, log: () => {} }), /Stopped before the next play: 3000 MB/);
  assert.deepEqual(did, ['use a.apk again', 'play fast-1', 'use b.apk again', 'play fast-1', 'stop']);
});

test('a play that fails lets go of the session too', async () => {
  const { did, fake, short } = sitting([9000]);
  fake.play = async () => { throw new Error('the app crashed'); };
  await assert.rejects(playAll(playsOf(['fast'], 1, pair), fake, { plays: 1, both: true, short, log: () => {} }), /crashed/);
  assert.deepEqual(did, ['use a.apk again', 'stop']);
});

test('the config\'s floor is a number of MB or left out: nothing else is read as «never stop»', () => {
  const base = { package: PKG, commands: { build: 'b', device: 'd' }, pages: '.', flows: { home: { open: [{ waitFor: 'home' }], steps: [{ name: 'launch', do: { launch: true }, seconds: 1 }] } } };
  const about = (memory) => problemsOf({ ...base, memory }, '.').filter((problem) => problem.startsWith('memory.floorMb'));
  for (const fine of [undefined, {}, { floorMb: 0 }, { floorMb: 4096 }, { floorMb: 2500.5 }]) assert.deepEqual(about(fine), [], JSON.stringify(fine));
  for (const wrong of [-1, null, false, '', '4096', NaN, Infinity]) assert.equal(about({ floorMb: wrong }).length, 1, JSON.stringify(wrong));
  assert.deepEqual(problemsOf(base, '.'), [], 'and the rest of this config is fine, so the check above is about memory alone');
});
