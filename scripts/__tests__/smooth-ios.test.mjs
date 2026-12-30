// scripts/smooth/ios.js: what is read from an iOS Simulator, and what is asked of one. No Simulator
// runs here (it needs a Mac): the Mac's programs are stand-ins that write down how they were called.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

const { centreIn, createDriver, hasTestId, installWith, isBack, isSimulator, judgeSteps, linkApproval, longestMs, parseSamples, prepareSimulator, rawRecordings, record, scrollTravel, unpackDriver, whileRecording } = createRequire(import.meta.url)('../smooth/ios.js');

test('a Simulator is told from an Android serial', () => {
  assert.equal(isSimulator('FDB90AD4-52AC-41C7-884E-76FB7B47AC7C'), true);
  assert.equal(isSimulator('emulator-5574'), false);
  assert.equal(isSimulator(undefined), false);
});

test('on a Simulator a tap lands on the testID that is on screen, not on its twin beside it', () => {
  const at = (X, identifier) => ({ identifier, frame: { X, Y: 100, Width: 100, Height: 50 } });
  const tree = { frame: { X: 0, Y: 0, Width: 400, Height: 800 }, children: [at(500, 'card'), { children: [at(20, 'card')] }] };
  assert.deepEqual(centreIn(tree, hasTestId('card'), { width: 400, height: 800 }), [70, 125]);
  assert.equal(centreIn(tree, hasTestId('nope'), { width: 400, height: 800 }), null);
});

test('a time profile is read through its back references, and each step gets its own samples', () => {
  const ms = (n) => n * 1e6;
  const xml = [
    `<row><sample-time id="1" fmt="a">${ms(1000)}</sample-time><thread id="2" fmt="Main Thread 0x1 (App, pid: 7)"><tid id="3">1</tid></thread><weight id="4" fmt="1.00 ms">1000000</weight><tagged-backtrace id="5"><frame id="6" name="layout"/></tagged-backtrace></row>`,
    `<row><sample-time id="7" fmt="b">${ms(1001)}</sample-time><thread ref="2"/><weight ref="4"/><tagged-backtrace ref="5"/></row>`,
    `<row><sample-time id="8" fmt="c">${ms(1500)}</sample-time><thread ref="2"/><weight ref="4"/><sentinel/></row>`,
    `<row><sample-time ref="7"/><thread id="10" fmt="com.facebook.react.runtime.JavaScript 0x2 (App, pid: 7)"/><weight ref="4"/><sentinel/></row>`,
    `<row><sample-time id="11" fmt="e">${ms(9000)}</sample-time><thread ref="2"/><weight ref="4"/><sentinel/></row>`,
  ].join('\n');
  const samples = parseSamples(xml);
  assert.deepEqual(samples.map(({ stack }) => stack), [['layout'], ['layout'], [], [], []]);
  const [step] = judgeSteps(samples, [{ name: 's', start: 50_500, end: 52_000, memoryMb: 300 }], 50_000);
  assert.deepEqual(step, { name: 's', memoryMb: 300, mainMs: 3, mainStuckMs: 2, jsMs: 1, jsStuckMs: 1 });
  assert.throws(() => judgeSteps(samples.slice(0, 1), [], 0), /nothing to judge/);
});

test('a rest ends a stretch', () => {
  const at = (...times) => times.map((time) => ({ time: time * 1e6, weight: 1e6 }));
  assert.equal(longestMs(at(0, 1, 2, 3, 20, 21)), 4);
  assert.equal(longestMs([]), 0);
});

test('a scroll goes down, or up when its count is negative', () => {
  assert.deepEqual(scrollTravel(3), { from: 0.75, to: 0.3, times: 3 });
  assert.deepEqual(scrollTravel(-2), { from: 0.3, to: 0.75, times: 2 });
});

test('going back is the app\'s own button, by its testID or by what it is called', () => {
  const at = (X, more) => ({ ...more, frame: { X, Y: 50, Width: 40, Height: 40 } });
  const screen = { width: 400, height: 800 };
  const tree = (button) => ({ frame: { X: 0, Y: 0, Width: 400, Height: 800 }, children: [at(300, { label: 'Share' }), at(10, button)] });
  assert.deepEqual(centreIn(tree({ label: 'Back' }), isBack('Back'), screen), [30, 70]);
  assert.deepEqual(centreIn(tree({ identifier: 'header-back' }), isBack(['Back', 'header-back']), screen), [30, 70]);
  assert.equal(centreIn(tree({ label: 'Close' }), isBack('Back'), screen), null);
});

test('a link is approved for its own scheme and the app being measured, so iOS does not stop to ask', () => {
  const [key, , app] = linkApproval('ordago://tournament/abc', 'com.example.app').slice(3);
  assert.equal(key, 'com.apple.CoreSimulator.CoreSimulatorBridge-->ordago');
  assert.equal(app, 'com.example.app');
});

test('the recorder is stopped whether the play ends, fails or never starts', async () => {
  let stopped = 0;
  const recording = (started) => ({ started, stop: async () => { stopped += 1; } });
  assert.equal(await whileRecording(recording(Promise.resolve()), () => 'steps'), 'steps');
  assert.equal(stopped, 1);
  await assert.rejects(whileRecording(recording(Promise.resolve()), () => { throw new Error('None of x appeared'); }), /None of x appeared/);
  assert.equal(stopped, 2);
  await assert.rejects(whileRecording(recording(Promise.reject(new Error('stopped before recording'))), () => 'steps'), /before recording/);
  assert.equal(stopped, 3);
});

test('only the raw recording its own recorder holds open is taken for deletion', () => {
  const listed = [
    'p80355', 'fcwd', 'n/', 'ftxt', 'n/Applications/Xcode.app/Contents/SharedFrameworks/ktraceDT.framework/Versions/A/ktraceDT',
    'f3', 'n/private/var/folders/1p/x/T/instrumentse85O2E.ktrace', 'f4', 'n/Users/me/kept.ktrace', '',
  ].join('\n');
  assert.deepEqual(rawRecordings(listed), ['/private/var/folders/1p/x/T/instrumentse85O2E.ktrace']);
  assert.deepEqual(rawRecordings(''), []);
});

test('a driver found half gone is unpacked whole again', (t) => {
  if (spawnSync('zip', ['-v']).status !== 0 || spawnSync('unzip', ['-v']).status !== 0) return t.skip('no zip here');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smooth-jar-'));
  try {
    const built = path.join(dir, 'src/driver-iPhoneSimulator/Debug-iphonesimulator');
    fs.mkdirSync(path.join(built, 'runner.app'), { recursive: true });
    fs.writeFileSync(path.join(built, 'runner.app/Info.plist'), 'plist');
    fs.writeFileSync(path.join(built, '../config.xctestrun'), 'run');
    execFileSync('zip', ['-qrm', 'runner.zip', 'runner.app'], { cwd: built });
    execFileSync('zip', ['-qr', path.join(dir, 'driver.jar'), 'driver-iPhoneSimulator'], { cwd: path.join(dir, 'src') });
    const work = path.join(dir, 'work');
    const whole = ['Debug-iphonesimulator/runner.app/Info.plist', 'config.xctestrun'];
    const missing = (products) => whole.filter((file) => !fs.existsSync(path.join(products, file)));
    const products = unpackDriver(path.join(dir, 'driver.jar'), work);
    assert.deepEqual(missing(products), []);
    whole.forEach((file) => fs.rmSync(path.join(products, file)));
    assert.deepEqual(missing(unpackDriver(path.join(dir, 'driver.jar'), work)), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the app is installed by the repo\'s own command, told which app, Simulator and JavaScript', () => {
  const given = [];
  const exec = (...args) => given.push(args);
  installWith({ ios: { install: 'bash install.sh' } }, { app: 'build/app', udid: 'UDID', js: 'build/js' }, exec);
  const [[shell, args, { env }]] = given;
  assert.deepEqual([shell, args], ['sh', ['-c', 'bash install.sh']]);
  assert.deepEqual([env.SMOOTH_APP, env.SMOOTH_UDID, env.SMOOTH_JS], [path.resolve('build/app'), 'UDID', path.resolve('build/js')]);
  assert.throws(() => installWith({}, { app: 'a', udid: 'u', js: 'j' }, exec), /no `ios\.install`/);
  assert.equal(given.length, 1);
});

// ----- the Simulator a measurement plays on: which JavaScript is in it, and who holds it -----

/** A Simulator that writes down what was done to it. `shows` is the testID on screen once the app opens. */
const fakeSimulator = ({ shows = 'home', config = {}, launchFails = false } = {}) => {
  const did = [];
  let drivers = 0;
  const tools = {
    createDriver: () => ({
      start: () => { drivers += 1; did.push('driver on'); },
      stop: () => { if (drivers > 0) drivers -= 1; did.push('driver off'); },
      findAny: () => ({ testId: typeof shows === 'function' ? shows() : shows }),
    }),
    installWith: (_config, { js }) => did.push(`install ${js}`),
    launch: () => { if (launchFails) throw new Error('the app did not open'); did.push('launch'); },
  };
  const session = prepareSimulator({
    udid: 'A1B2C3D4-0000-1111-2222-333344445555', app: 'app', out: makeOut(), flow: { open: [{ waitFor: 'home' }] },
    config: { package: 'com.example.app', login: { flow: 'login.yaml', signedOut: 'signin' }, ...config },
    maestroLogin: (pkg) => { assert.equal(drivers, 0, 'two drivers cannot share a Simulator'); did.push(`sign in ${pkg}`); },
  }, tools);
  return { did, session, running: () => drivers };
};
const makeOut = () => fs.mkdtempSync(path.join(os.tmpdir(), 'smooth-ios-'));

test('one build is installed once, and a pair played in turns is installed again for every play', () => {
  const { did, session } = fakeSimulator();
  session.use('js-before');
  session.use('js-before');
  assert.deepEqual(did, ['install js-before', 'driver on', 'launch'], 'the same JavaScript is left as it is');

  did.length = 0;
  session.use('js-after', true);
  session.use('js-before', true);
  session.use('js-before', true);
  assert.deepEqual(did.filter((each) => each.startsWith('install')), ['install js-after', 'install js-before', 'install js-before'], 'both sides pay for an install');
  assert.deepEqual(did.slice(0, 4), ['driver off', 'install js-after', 'driver on', 'launch'], 'the driver lets go of the app before it is replaced');
});

test('another JavaScript replaces the one installed, with one driver at a time', () => {
  const { did, session, running } = fakeSimulator();
  session.use('js-before');
  session.use('js-after');
  assert.deepEqual(did, ['install js-before', 'driver on', 'launch', 'driver off', 'install js-after', 'driver on', 'launch']);
  assert.equal(running(), 1);
  session.stop();
  assert.equal(running(), 0);
});

test('a signed-out app is signed in with the driver out of the way, under the name the Simulator knows it by', () => {
  const { did, session, running } = fakeSimulator({ shows: 'signin', config: { ios: { install: 'x', package: 'com.example.app.ios' } } });
  session.use('js');
  assert.deepEqual(did, ['install js', 'driver on', 'launch', 'driver off', 'sign in com.example.app.ios', 'driver on']);
  assert.equal(running(), 1, 'and it is ready to play');
});

test('an app with no sign-in screen is played as it opens', () => {
  const { did, session } = fakeSimulator({ shows: 'signin', config: { login: undefined } });
  session.use('js');
  assert.deepEqual(did, ['install js', 'driver on', 'launch']);
});

test('an app that does not open leaves no driver behind, and the next build is installed afresh', () => {
  const broken = fakeSimulator({ launchFails: true });
  assert.throws(() => broken.session.use('js'), /did not open/);
  assert.equal(broken.running(), 0);

  let fails = true;
  const { did, session, running } = fakeSimulator({ shows: () => { if (fails) throw new Error('nothing on screen'); return 'home'; } });
  assert.throws(() => session.use('js'), /nothing on screen/);
  assert.equal(running(), 0);
  fails = false;
  did.length = 0;
  session.use('js');
  assert.deepEqual(did, ['install js', 'driver on', 'launch'], 'a build that never got to play is not taken for installed');
  assert.equal(running(), 1);
});

// ----- what a play asks of the Mac -----

const HELPER = '999999';

/**
 * The Mac's programs, as stand-ins first in the PATH. The recorder runs until it is interrupted, and a
 * helper of its own holds the raw recording open, as in Instruments: `raw: false` is one that left none.
 */
const fakeMac = (t, { children = [], raw = true } = {}) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smooth-mac-'));
  const at = (name) => path.join(dir, name);
  const rawFile = at('instrumentsMine.ktrace');
  const stranger = at('instrumentsOther.ktrace');
  [rawFile, stranger].forEach((file) => fs.writeFileSync(file, 'raw'));
  const tree = { frame: { X: 0, Y: 0, Width: 400, Height: 800 }, children };
  const programs = {
    curl: `if (args.at(-1).endsWith('/viewHierarchy')) console.log(${JSON.stringify(JSON.stringify({ axElement: tree }))});`,
    xcrun: `
      if (args[1] === 'launch') console.log('com.example.app: 4242');
      if (args[0] === 'xctrace') {
        process.on('SIGINT', () => setTimeout(() => {
          note('recorder ended', fs.existsSync(${JSON.stringify(rawFile)}) ? 'raw still there' : 'raw already gone');
          process.exit(0);
        }, 100));
        setInterval(() => {}, 1000);
        fs.writeFileSync(${JSON.stringify(at('recorder'))}, String(process.pid));
      }`,
    notifyutil: `setInterval(() => { if (fs.existsSync(${JSON.stringify(at('recorder'))})) process.exit(0); }, 10);`,
    pgrep: `
      if (args[1] !== fs.readFileSync(${JSON.stringify(at('recorder'))}, 'utf8')) process.exit(1);
      console.log('${HELPER}');`,
    lsof: `
      if (!${raw} || !args[1].split(',').includes('${HELPER}')) process.exit(1);
      console.log(${JSON.stringify(`p${HELPER}\nf3\nn${rawFile}`)});`,
    footprint: `console.log('Footprint: 300 MB');`,
  };
  fs.mkdirSync(at('bin'));
  Object.entries(programs).forEach(([name, body]) => fs.writeFileSync(at(`bin/${name}`), `#!${process.execPath}
const fs = require('fs');
const args = process.argv.slice(2);
const note = (...what) => fs.appendFileSync(${JSON.stringify(at('calls'))}, JSON.stringify(what) + '\\n');
note('${name}', ...args);
${body}
`, { mode: 0o755 }));
  const before = process.env.PATH;
  process.env.PATH = `${at('bin')}:${before}`;
  t.after(() => {
    process.env.PATH = before;
    // Only where the code under test left it running: then this file would never end.
    try { process.kill(Number(fs.readFileSync(at('recorder'), 'utf8')), 'SIGKILL'); } catch { /* it had ended */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const calls = (name) => (fs.existsSync(at('calls')) ? fs.readFileSync(at('calls'), 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : [])
    .filter(([program]) => program === name).map(([, ...args]) => args);
  return { dir, rawFile, stranger, calls, touches: () => calls('curl').filter((args) => args.at(-1).endsWith('/touch')).map((args) => JSON.parse(args[args.indexOf('-d') + 1])) };
};
const button = (X, more) => ({ ...more, frame: { X, Y: 50, Width: 40, Height: 40 } });
const BACK_STEP = { key: 'KEYCODE_BACK' };

test('a link is approved before the step, and opened on that Simulator when the step runs', (t) => {
  const mac = fakeMac(t);
  const act = createDriver('UDID', 'com.example.app', mac.dir).prepare({ link: 'ordago://tournament/abc' });
  const approval = ['simctl', 'spawn', 'UDID', ...linkApproval('ordago://tournament/abc', 'com.example.app')];
  assert.deepEqual(mac.calls('xcrun'), [approval]);
  act();
  assert.deepEqual(mac.calls('xcrun'), [approval, ['simctl', 'openurl', 'UDID', 'ordago://tournament/abc']]);
});

test('going back touches the middle of the app\'s own button, only when the step runs', (t) => {
  const mac = fakeMac(t, { children: [button(300, { label: 'Share' }), button(10, { label: 'Volver' })] });
  const act = createDriver('UDID', 'com.example.app', mac.dir, 'Volver').prepare(BACK_STEP);
  assert.deepEqual(mac.touches(), []);
  act();
  assert.deepEqual(mac.touches(), [{ x: 30, y: 70 }]);
});

test('going back says what is missing, the name in the config or the button on screen, and touches nothing', (t) => {
  const mac = fakeMac(t, { children: [button(300, { label: 'Share' })] });
  assert.throws(() => createDriver('UDID', 'com.example.app', mac.dir).prepare(BACK_STEP), /no `ios\.back`/);
  assert.throws(() => createDriver('UDID', 'com.example.app', mac.dir, ['Volver', 'header-back']).prepare(BACK_STEP), /No button called Volver or header-back/);
  assert.deepEqual(mac.touches(), []);
});

test('a recorder that left no raw recording is stopped all the same, and nobody else\'s is deleted', async (t) => {
  const mac = fakeMac(t, { raw: false });
  const recording = record('UDID', 4242, path.join(mac.dir, 'play.trace'));
  await recording.started;
  await recording.stop();
  assert.equal(mac.calls('recorder ended').length, 1);
  assert.ok(fs.existsSync(mac.rawFile) && fs.existsSync(mac.stranger));
});

/** A whole play, from the config to the recorder, with the button the config names for going back. */
const play = (mac, back) => {
  const out = path.join(mac.dir, 'out');
  const flow = { open: [{ waitFor: 'home' }], steps: [{ name: 'back', do: BACK_STEP, seconds: 0 }] };
  return prepareSimulator({ udid: 'UDID', app: 'app', out, flow, config: { package: 'com.example.app', ios: { back } } }).play(out);
};
const HOME = [button(100, { identifier: 'home' }), button(10, { label: 'Volver' })];

test('a play goes back by the config\'s name, and deletes its own raw recording once the recorder has ended', async (t) => {
  const mac = fakeMac(t, { children: HOME });
  const { steps } = await play(mac, 'Volver');
  assert.deepEqual(steps.map(({ name, memoryMb }) => [name, memoryMb]), [['back', 300]]);
  assert.deepEqual(mac.touches(), [{ x: 30, y: 70 }]);
  assert.deepEqual(mac.calls('recorder ended'), [['raw still there']]);
  assert.ok(!fs.existsSync(mac.rawFile));
  assert.ok(fs.existsSync(mac.stranger), 'another recorder\'s is left alone');
});

test('a play whose step fails ends the recorder and deletes its raw recording too', async (t) => {
  const mac = fakeMac(t, { children: HOME });
  await assert.rejects(play(mac, 'Atrás'), /No button called Atrás/);
  assert.deepEqual(mac.calls('recorder ended'), [['raw still there']]);
  assert.ok(!fs.existsSync(mac.rawFile));
  assert.ok(fs.existsSync(mac.stranger));
});
