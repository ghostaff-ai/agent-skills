// The slow network and the count of requests: scripts/smooth/network.js, and where measure.js,
// slow.js, compare.js and config.js meet it. The server and the sockets are real ones.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { countsOf, isRequestLine, serve, slowOf, startProxy } = require('../smooth/network.js');
const { recordSteps, throughProxy, untilQuiet } = require('../smooth/measure.js');
const { readSpeeds } = require('../smooth/slow.js');
const { compare, table } = require('../smooth/compare.js');
const { problemsOf } = require('../smooth/config.js');

const scratch = (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'smooth-network-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

/** A test server that answers every request with `body`, on a port of its own. */
const testServer = async (t, body = 'x'.repeat(2000)) => {
  const server = http.createServer((request, response) => request.resume().on('end', () => response.end(body)));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return server.address().port;
};

/** `count` requests on one kept connection, as an app's HTTP client makes them. Answers how long each took. */
const ask = async (port, count, t) => {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  t.after(() => agent.destroy());
  const took = [];
  for (let i = 0; i < count; i += 1) {
    const began = Date.now();
    await new Promise((resolve, reject) => {
      http.request({ port, host: '127.0.0.1', agent, method: 'POST', path: '/rest/v1/rpc/thing' }, (response) => {
        response.resume().on('end', resolve);
      }).on('error', reject).end('{"some":"body"}');
    });
    took.push(Date.now() - began);
  }
  return took;
};

test('every request and byte that passes is written down, and the answers are the server\'s own', async (t) => {
  const port = await testServer(t);
  const log = path.join(scratch(t), 'network.log');
  const proxy = await serve({ ports: [port], log });
  t.after(proxy.close);
  assert.notEqual(proxy.ports[port], port);
  const before = Date.now();
  const took = await ask(proxy.ports[port], 3, t);
  const written = readFileSync(log, 'utf8');
  assert.match(written, /^ports \{/);
  const [counted] = countsOf(written, [{ at: before, until: Date.now() }]);
  assert.equal(counted.requests, 3, 'three requests on one connection are three');
  assert.ok(counted.netKb >= 6 && counted.netKb <= 8, `three answers of 2 KB and their headers, not ${counted.netKb}`);
  assert.ok(Math.max(...took) < 200, 'with nothing asked of it, it adds no wait');
});

test('a slow network holds each answer a round trip, a new connection one more, and big answers by their size', async (t) => {
  const port = await testServer(t, 'x'.repeat(20000));
  const log = path.join(scratch(t), 'network.log');
  const proxy = await serve({ ports: [port], log, roundTripMs: 120, kbps: 1600 });
  t.after(proxy.close);
  const [first, second] = await ask(proxy.ports[port], 2, t);
  // 20 KB at 1600 kbit/s is 100 ms.
  assert.ok(second >= 200 && second < 600, `a round trip and the answer's size, not ${second} ms`);
  assert.ok(first >= second + 80, `the first pays for its connection: ${first} ms against ${second}`);
});

test('what is not a request is not counted as one', () => {
  assert.ok(isRequestLine(Buffer.from('GET /rest/v1/x HTTP/1.1\r\n')));
  assert.ok(isRequestLine(Buffer.from('OPTIONS * HTTP/1.1\r\n')));
  assert.ok(!isRequestLine(Buffer.from([0x81, 0x85, 0x37, 0xfa, 0x21, 0x3d])), 'a socket\'s frame');
  assert.ok(!isRequestLine(Buffer.from('{"json":"body"}')));
});

test('a step is given what passed inside it, and nothing from before or after', () => {
  const log = ['ports {"1":2}', '90 r 1', '100 r 1', '100 u 512', '150 d 2048', '200 r 1', '260 d 9999', ''].join('\n');
  assert.deepEqual(countsOf(log, [{ at: 100, until: 200 }, { at: 250, until: 300 }]), [{ requests: 2, netKb: 3 }, { requests: 0, netKb: 10 }]);
});

test('the config says whether there is a slow network to play, and only then is it a speed', () => {
  assert.equal(slowOf(undefined), null);
  assert.equal(slowOf({}), null, 'counted, never slowed');
  assert.deepEqual(slowOf({ roundTripMs: 300 }), { roundTripMs: 300, kbps: 0 });
  assert.deepEqual(readSpeeds(undefined, true), ['fast', 'slow', 'network']);
  assert.deepEqual(readSpeeds('network', true), ['network']);
  assert.deepEqual(readSpeeds(undefined), ['fast', 'slow']);
  assert.throws(() => readSpeeds('network'), /network\.roundTripMs/);
});

test('started beside a measurement, it listens before anything is played and ends when told', async (t) => {
  const port = await testServer(t);
  const log = path.join(scratch(t), 'network.log');
  const proxy = startProxy({ ports: [port], log, slow: null });
  t.after(proxy.stop);
  assert.ok(proxy.ports[port] > 0);
  await ask(proxy.ports[port], 1, t);
  assert.match(readFileSync(log, 'utf8'), / r 1\n/);
});

const fakeDevice = () => {
  const calls = [];
  return { calls, adb: (args) => { calls.push(args.join(' ')); return ''; } };
};
const started = [];
const fakeStart = (asked) => {
  started.push(asked);
  return { ports: { 54321: 40001 }, log: asked.log, stop: () => started.push('stopped') };
};

test('a play goes through the proxy only where the config has a network, slow only for its own speed, and the straight way comes back', () => {
  const device = fakeDevice();
  assert.equal(throughProxy(device, { reversePorts: [54321] }, '/out', 'fast', fakeStart), null);
  assert.deepEqual(device.calls, []);

  const config = { reversePorts: [54321], network: { roundTripMs: 300, kbps: 1600 } };
  started.length = 0;
  const fast = throughProxy(device, config, '/out', 'fast', fakeStart);
  assert.equal(started[0].slow, null, 'the fast and the slow phone are counted, not slowed');
  assert.deepEqual(device.calls, ['reverse tcp:54321 tcp:40001']);
  fast.stop();
  assert.deepEqual(device.calls.at(-1), 'reverse tcp:54321 tcp:54321');
  assert.equal(started.at(-1), 'stopped');

  started.length = 0;
  throughProxy(device, config, '/out', 'network', fakeStart);
  assert.deepEqual(started[0].slow, { roundTripMs: 300, kbps: 1600 });
  assert.equal(started[0].log, path.join('/out', 'network.log'));
  assert.equal(throughProxy(device, config, '/out', 'network', fakeStart).slow, true);
  assert.equal(throughProxy(device, config, '/out', 'slow', fakeStart).slow, false, 'a slow phone is not a slow network');
});

test('a slow-network step ends when the wire has been quiet for a second, and is not waited for for ever', (t) => {
  const log = path.join(scratch(t), 'network.log');
  writeFileSync(log, 'ports {}\n');
  let seconds = 0;
  // An answer that keeps arriving for three seconds, then nothing.
  const arriving = () => { seconds += 1; if (seconds <= 3) writeFileSync(log, `${seconds} d 4096\n`, { flag: 'a' }); };
  assert.equal(untilQuiet(log, arriving), 4);
  const never = () => writeFileSync(log, '1 d 1\n', { flag: 'a' });
  assert.equal(untilQuiet(log, never), 30);
});

test('each step of a play carries its requests and bytes, by this computer\'s clock', (t) => {
  const out = scratch(t);
  const log = path.join(out, 'network.log');
  const device = {
    serial: 'emulator-5554',
    adb: () => Buffer.alloc(0),
    prepare: () => 'input tap 1 1',
    shell: (command) => {
      // The tap's request leaves when the step's clock starts.
      if (command.includes('input tap')) writeFileSync(log, `${Date.now()} r 1\n${Date.now()} d 4096\n`, { flag: 'a' });
      if (command.startsWith('cat /proc/uptime')) return '100.0 0\n';
      if (command.startsWith('pidof')) return '42\n';
      if (command.startsWith('su 0 kill')) return 'asked\n';
      return '';
    },
  };
  const flow = { steps: [{ name: 'open', do: { tap: 'x' }, seconds: 0.01 }, { name: 'again', do: { tap: 'x' }, seconds: 0.01 }] };
  const steps = recordSteps(device, { package: 'com.example.app' }, flow, out, 'fast', { log });
  assert.deepEqual(steps.map(({ requests, netKb }) => [requests, netKb]), [[1, 4], [1, 4]]);
  assert.ok(!('at' in steps[0]) && !('until' in steps[0]), 'the computer\'s clock stays out of what the analyser reads');
  const without = recordSteps(device, { package: 'com.example.app' }, flow, out, 'fast');
  assert.ok(!('requests' in without[0]), 'no proxy, no column');
});

const result = (requests, netKb) => ({
  flow: 'home', device: 'emulator-5554', sitting: 's', loads: [0.1],
  steps: [{ name: 'company-scroll (slow network)', lateFrames: [0, 0, 0, 0, 0], requests, netKb }],
});

test('fewer requests is a change like any other, and a long row keeps its columns', () => {
  const before = result([57, 57, 58, 57, 57], [400, 400, 401, 400, 400]);
  const after = result([50, 50, 50, 51, 50], [398, 400, 401, 400, 400]);
  const { verdicts, text } = compare(before, after);
  assert.deepEqual(verdicts, [{ step: 'company-scroll (slow network)', metric: 'requests', verdict: 'better' }]);
  assert.match(text, /57→50 \+/);
  const [head, row] = table(before).split('\n');
  assert.match(head, /requests\s+net KB$/);
  assert.equal(head.length, row.length);
});

test('a network in the config needs ports to stand in front of', () => {
  const base = { package: 'a.b', commands: { build: 'b', device: 'd' }, pages: '.', flows: { home: { open: [{ waitFor: 'x' }], steps: [{ name: 'go', do: { launch: true }, seconds: 1 }] } } };
  assert.deepEqual(problemsOf({ ...base, reversePorts: [54321], network: { roundTripMs: 300 } }, '.'), []);
  assert.match(problemsOf({ ...base, network: {} }, '.').join('\n'), /network: it stands in front of `reversePorts`/);
  assert.match(problemsOf({ ...base, reversePorts: [1], network: { kbps: 'fast' } }, '.').join('\n'), /roundTripMs and kbps are numbers/);
});
