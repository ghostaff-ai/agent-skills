// Unit tests for scripts/agent-capacity.js.
//
// The failure this exists to prevent: an orchestrator admitting one more worker
// into lanes or RAM that cannot take it, because one signal was misread as
// "fine". Every check must be able to say no on its own.
//
// Run with: node --test scripts/__tests__/agent-capacity.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { decide, LIMITS, readConfig, readCiQueue, memAvailableFromMeminfo, memAvailableFromVmStat, readMemAvailableMb, countEmulatorSuites, parseArgs } = require('../agent-capacity.js');
const SCRIPT = require.resolve('../agent-capacity.js');

const idle = {
  ci: { queuedSelfHosted: 0, oldestQueuedMinutes: null, oldestQueuedJob: null },
  memAvailableMb: 8000,
  localEmulatorSuites: 0,
};

test('admits when every signal has headroom', () => {
  const v = decide(idle);
  assert.equal(v.admit, true);
  assert.deepEqual(
    v.checks.map((c) => c.name),
    ['ci', 'ram', 'emulators']
  );
});

test('each check alone can refuse', () => {
  const backlog = { ...idle, ci: { queuedSelfHosted: 3, oldestQueuedMinutes: LIMITS.ciQueueMaxMinutes + 1, oldestQueuedJob: 'Lint + Unit' } };
  const lowRam = { ...idle, memAvailableMb: LIMITS.minAvailableMb - 1 };
  const emulators = { ...idle, localEmulatorSuites: LIMITS.maxLocalEmulatorSuites };
  for (const [label, signals, failing] of [
    ['ci backlog', backlog, 'ci'],
    ['low ram', lowRam, 'ram'],
    ['emulators full', emulators, 'emulators'],
  ]) {
    const v = decide(signals);
    assert.equal(v.admit, false, label);
    assert.deepEqual(
      v.checks.filter((c) => !c.ok).map((c) => c.name),
      [failing],
      label
    );
  }
});

test('the CI refusal names the job that is waiting, so the leader can judge a stranded one', () => {
  const v = decide({ ...idle, ci: { queuedSelfHosted: 1, oldestQueuedMinutes: 90, oldestQueuedJob: 'Android E2E — https://x' } });
  assert.match(v.checks[0].detail, /Android E2E/);
});

test('a limit override applies to this call only', () => {
  const { limits } = parseArgs(['--max-queue-min', '120']);
  assert.equal(limits.ciQueueMaxMinutes, 120);
  assert.equal(LIMITS.ciQueueMaxMinutes, 30);
  assert.throws(() => parseArgs(['--max-queue-min', 'lots']), /needs a number/);
  assert.throws(() => parseArgs(['--bogus']), /unknown argument/);
});

test('reads MemAvailable, and refuses to guess when it is absent', () => {
  assert.equal(memAvailableFromMeminfo('MemTotal:  12247040 kB\nMemAvailable:    7168000 kB\n'), 7000);
  assert.throws(() => memAvailableFromMeminfo('MemTotal: 1 kB\n'), /MemAvailable not found/);
});

const VM_STAT = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                     6400.
Pages active:                                 230339.
Pages inactive:                               285954.
Pages speculative:                              4185.
Pages wired down:                             713768.
Pages purgeable:                                1280.
"Translation faults":                      657771668.
File-backed pages:                            128000.
Anonymous pages:                              363286.
Pages stored in compressor:                   603328.
`;

test('on macOS, available is free + file cache + purgeable, in the page size vm_stat states', () => {
  // (6400 + 128000 + 1280) pages of 16 KiB. Active and inactive anonymous pages are not in it:
  // giving those up means compressing or swapping a running program.
  assert.equal(memAvailableFromVmStat(VM_STAT), 2120);
  assert.equal(memAvailableFromVmStat(VM_STAT.replace('16384', '4096')), 530);
});

test('a vm_stat with any part missing is an error, never a smaller or larger number', () => {
  for (const part of ['page size of 16384 bytes', 'Pages free:', 'File-backed pages:', 'Pages purgeable:']) {
    assert.throws(() => memAvailableFromVmStat(VM_STAT.replace(part, 'gone')), /vm_stat/, part);
  }
  assert.throws(() => memAvailableFromVmStat(''), /vm_stat/);
});

test('each platform reads its own source, and a source that fails is an error', () => {
  const never = () => assert.fail('read the other platform\'s source');
  const readMeminfo = () => 'MemAvailable:    7168000 kB\n';
  assert.equal(readMemAvailableMb({ platform: 'darwin', runVmStat: () => VM_STAT, readMeminfo: never }), 2120);
  assert.equal(readMemAvailableMb({ platform: 'linux', runVmStat: never, readMeminfo }), 7000);
  const fails = () => { throw new Error('spawnSync vm_stat ENOENT'); };
  assert.throws(() => readMemAvailableMb({ platform: 'darwin', runVmStat: fails, readMeminfo }), /ENOENT/);
});

test('the script reaches a verdict on this machine, from its real memory', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'capacity-run-'));
  try {
    const r = spawnSync(process.execPath, [SCRIPT, '--json'], { cwd: root, encoding: 'utf8' });
    assert.ok(r.status === 0 || r.status === 2, `exit ${r.status}: ${r.stderr}`);
    const { memAvailableMb } = JSON.parse(r.stdout).signals;
    assert.ok(memAvailableMb > 0 && memAvailableMb < os.totalmem() / 2 ** 20, `${memAvailableMb} MB`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('on macOS, a vm_stat that cannot be read exits 1 with no verdict', { skip: process.platform !== 'darwin' }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'capacity-blind-'));
  try {
    fs.writeFileSync(path.join(root, 'vm_stat'), '#!/bin/sh\necho "no statistics"\n', { mode: 0o755 });
    const r = spawnSync(process.execPath, [SCRIPT], { cwd: root, encoding: 'utf8', env: { ...process.env, PATH: `${root}:${process.env.PATH}` } });
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stderr, /vm_stat/);
    assert.equal(r.stdout, '');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('counts emulator JVMs, not processes that merely mention one', () => {
  const ps = [
    '/usr/bin/java -Duser.language=en -jar /home/u/.cache/firebase/emulators/cloud-firestore-emulator-v1.19.7.jar --host 127.0.0.1',
    '/usr/bin/java -jar /home/u/.cache/firebase/emulators/cloud-firestore-emulator-v1.19.7.jar --port 18080',
    'grep cloud-firestore-emulator',
    'node scripts/run-tests-with-emulators.js',
  ].join('\n');
  assert.equal(countEmulatorSuites(ps), 2);
});

test('reads the queue from both queued and in-progress runs, counting only waiting self-hosted jobs', async () => {
  const now = Date.parse('2026-10-03T10:00:00Z');
  const ago = (min) => new Date(now - min * 60000).toISOString();
  const job = (status, labels, minutesAgo, name) => ({ status, labels, created_at: ago(minutesAgo), name, html_url: `https://x/${name}` });
  const responses = {
    'runs?status=queued': { workflow_runs: [{ id: 1 }] },
    'runs?status=in_progress': { workflow_runs: [{ id: 2 }] },
    'runs/1/jobs': { jobs: [job('queued', ['self-hosted', 'repo-ci'], 12, 'lint')] },
    'runs/2/jobs': {
      jobs: [
        job('in_progress', ['self-hosted', 'repo-ci-medium'], 90, 'running-not-waiting'),
        job('completed', ['self-hosted', 'repo-ci'], 120, 'done'),
        job('queued', ['ubuntu-latest'], 200, 'hosted-not-ours-to-count'),
        job('pending', ['self-hosted', 'repo-ci-light'], 40, 'oldest-waiting'),
      ],
    },
  };
  const fetchJson = async (apiPath) => {
    const key = Object.keys(responses).find((k) => apiPath.includes(k));
    assert.ok(key, `unexpected API call ${apiPath}`);
    return responses[key];
  };
  const ci = await readCiQueue(fetchJson, now, { repo: 'o/r' });
  assert.equal(ci.queuedSelfHosted, 2);
  assert.equal(ci.oldestQueuedMinutes, 40);
  assert.match(ci.oldestQueuedJob, /oldest-waiting/);
});

test('an idle queue reads as no waiting job, not as zero minutes', async () => {
  const ci = await readCiQueue(async (p) => (p.includes('/jobs') ? { jobs: [] } : { workflow_runs: [] }), Date.now(), { repo: 'o/r' });
  assert.deepEqual(ci, { queuedSelfHosted: 0, oldestQueuedMinutes: null, oldestQueuedJob: null });
});

test('a repo with no self-hosted queue is not refused on CI, and says it did not measure', () => {
  const v = decide({ ...idle, ci: null });
  assert.equal(v.admit, true);
  assert.match(v.checks.find((c) => c.name === 'ci').detail, /not measured/);
});

test('limits come from the repo\'s orchestrate config', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'capacity-cfg-'));
  try {
    assert.deepEqual(readConfig(root), { limits: LIMITS, runnerLabel: null });
    fs.mkdirSync(path.join(root, '.agents'));
    fs.writeFileSync(
      path.join(root, '.agents', 'orchestrate.config.json'),
      JSON.stringify({ maxConcurrentEmulatorSuites: 1, capacity: { minAvailableMb: 5000, ciQueue: { runnerLabel: 'my-ci', maxMinutes: 10 } } })
    );
    assert.deepEqual(readConfig(root), {
      limits: { ciQueueMaxMinutes: 10, minAvailableMb: 5000, maxLocalEmulatorSuites: 1 },
      runnerLabel: 'my-ci',
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
