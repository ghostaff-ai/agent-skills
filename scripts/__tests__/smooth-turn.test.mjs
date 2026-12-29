// The queue several agents share on one computer: a measurement is never beside
// anything, nobody waits forever, and a process that died holds no place.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

const makeTmpDir = (prefix) => mkdtempSync(path.join(os.tmpdir(), prefix));

const { mayStart } = createRequire(import.meta.url)('../smooth/turn.js');
const TURN = path.resolve(import.meta.dirname, '../smooth/turn.js');
// This suite is itself heavy work, so it often runs inside a turn: not one of the turns under test.
delete process.env.SMOOTH_TURN;

const queue = (...kinds) => kinds.map((kind, index) => ({ name: `${index}.1.${kind}`, kind }));
const starts = (...kinds) => queue(...kinds).filter(({ name }) => mayStart(queue(...kinds), name)).map(({ name }) => Number(name[0]));

test('two at work at once, a measurement alone, and nobody overtakes', () => {
  assert.deepEqual(starts('work', 'work', 'work'), [0, 1]);
  assert.deepEqual(starts('measure', 'work', 'measure'), [0]);
  assert.deepEqual(starts('work', 'measure', 'work'), [0], 'work that came later does not hold the measurement back');
});

test('a measurement and work never overlap, and each keeps its exit code', async () => {
  const dir = makeTmpDir('smooth-turn-');
  const log = path.join(dir, 'log');
  const env = { ...process.env, SMOOTH_QUEUE: path.join(dir, 'queue') };
  const run = (kind, code) =>
    new Promise((resolve) => {
      spawn(process.execPath, [TURN, kind, '--', 'sh', '-c', `echo "+${kind}" >> ${log}; sleep 0.3; echo "-${kind}" >> ${log}; exit ${code}`], { env })
        .on('close', resolve);
    });
  assert.deepEqual(await Promise.all([run('work', 0), run('measure', 3), run('work', 4), run('measure', 0)]), [0, 3, 4, 0]);
  const lines = readFileSync(log, 'utf8').trim().split('\n');
  assert.equal(lines.length, 8);
  lines.forEach((line, index) => line === '+measure' && assert.equal(lines[index + 1], '-measure'));
  assert.deepEqual(readdirSync(env.SMOOTH_QUEUE), []);
});

test('inside a turn there is no second wait, and a measurement never starts inside work', () => {
  const env = { ...process.env, SMOOTH_QUEUE: makeTmpDir('smooth-turn-') };
  const nested = (outer, inner) =>
    spawnSync(process.execPath, [TURN, outer, '--', process.execPath, TURN, inner, '--', 'true'], { env, timeout: 5000, encoding: 'utf8' });
  assert.equal(nested('measure', 'measure').status, 0);
  assert.equal(nested('work', 'work').status, 0);
  assert.match(nested('work', 'measure').stderr, /runs alone/);
});

test('a place whose process died is given up, and a wrong call is refused', () => {
  const dir = makeTmpDir('smooth-turn-');
  const env = { ...process.env, SMOOTH_QUEUE: dir };
  const { pid } = spawnSync('true');
  writeFileSync(path.join(dir, `${'0'.repeat(20)}.${pid}.measure`), '');
  assert.equal(spawnSync(process.execPath, [TURN, 'work', '--', 'true'], { env, timeout: 5000 }).status, 0);
  assert.equal(spawnSync(process.execPath, [TURN, 'rest', '--', 'true'], { env }).status, 1);
});
