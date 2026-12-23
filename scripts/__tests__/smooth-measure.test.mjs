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
const { createDevice, install, pidOf, signIn } = require(MEASURE);

const PKG = 'com.example.app';
const EMULATOR = 'emulator-5554';
const PHONE = '192.0.2.7:5555';
const config = (login = { flow: 'login.yaml', signedOut: 'email' }) => ({ package: PKG, reversePorts: [54321], login });
const ana = { as: { EMAIL: 'ana@example.com' }, open: [{ waitFor: 'home' }] };
const luis = { ...ana, as: { EMAIL: 'luis@example.com' } };

/** A device that keeps the mark `signIn` leaves on it, showing `shows` once the app opens. */
const fakeDevice = (shows = 'home') => {
  const calls = [];
  let mark = '';
  return {
    calls,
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
  device.calls.length = 0;
  signIn(device, serial, config(login), flow, (_, args) => { played = args; return { status, stdout: 'no such button' }; });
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
  assert.throws(() => prepare({ fly: 1 }), /Unknown action/);
});

test('an app that is gone at the end of a step stops the run and names the step', () => {
  assert.equal(pidOf({ shell: () => '4242 4300\n' }, PKG, 'open'), 4242);
  assert.throws(() => pidOf({ shell: () => '\n' }, PKG, 'open'), /open: .*not running/);
});

test('why hands the analyser the step and its recording, and refuses a step that is not there', (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'smooth-why-'));
  t.after(() => rmSync(dir, { recursive: true }));
  mkdirSync(path.join(dir, 'bin'));
  writeFileSync(path.join(dir, 'bin/uvx'), `#!/bin/sh\necho "$@" > '${dir}/args'\ncat > '${dir}/stdin'\n`, { mode: 0o755 });
  const steps = [{ name: 'open', pid: 1, start: 0, end: 1 }];
  writeFileSync(path.join(dir, 'steps.json'), JSON.stringify(steps));
  const why = (step) => spawnSync(process.execPath, [MEASURE, 'why', dir, step], {
    encoding: 'utf8', env: { ...process.env, PATH: `${dir}/bin:${process.env.PATH}` },
  });
  assert.equal(why('open').status, 0);
  assert.ok(readFileSync(path.join(dir, 'args'), 'utf8').trim().endsWith(`why ${dir}/trace.pftrace open`));
  assert.deepEqual(JSON.parse(readFileSync(path.join(dir, 'stdin'), 'utf8')), steps);
  const refused = why('opne');
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /No step "opne": open/);
});
