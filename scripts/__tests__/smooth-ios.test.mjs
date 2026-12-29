// scripts/smooth/ios.js: what is read from an iOS Simulator. None of it runs here (it needs a Mac):
// these pin the reading of its recordings and what the repo's install command is handed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';

const { centreIn, installWith, isSimulator, judgeSteps, longestMs, parseSamples, scrollTravel } = createRequire(import.meta.url)('../smooth/ios.js');

test('a Simulator is told from an Android serial', () => {
  assert.equal(isSimulator('FDB90AD4-52AC-41C7-884E-76FB7B47AC7C'), true);
  assert.equal(isSimulator('emulator-5574'), false);
  assert.equal(isSimulator(undefined), false);
});

test('on a Simulator a tap lands on the testID that is on screen, not on its twin beside it', () => {
  const at = (X, identifier) => ({ identifier, frame: { X, Y: 100, Width: 100, Height: 50 } });
  const tree = { frame: { X: 0, Y: 0, Width: 400, Height: 800 }, children: [at(500, 'card'), { children: [at(20, 'card')] }] };
  assert.deepEqual(centreIn(tree, 'card', { width: 400, height: 800 }), [70, 125]);
  assert.equal(centreIn(tree, 'nope', { width: 400, height: 800 }), null);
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
