#!/usr/bin/env node
/**
 * Several agents on one computer: a measurement runs alone, heavy work runs
 * beside other heavy work, and a busy computer never spoils a number.
 *
 *   node scripts/smooth/turn.js work -- pnpm typecheck           tests, types, lint, builds: WORKERS at once
 *   node scripts/smooth/turn.js measure -- pnpm smooth:measure run ...     alone
 *
 * It is one queue for every repo and worktree of this computer, first come first served: a
 * measurement waits for the work before it, and work that arrives later waits
 * behind the measurement. Exits with the command's own code. A place in the queue
 * is a file named after its process, so one that died gives up its place.
 *
 * `measure.js run` takes its turn by itself. A before and an after belong in one:
 *   node scripts/smooth/turn.js measure -- sh -c 'pnpm smooth:measure run … && pnpm smooth:measure run …'
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const QUEUE = process.env.SMOOTH_QUEUE || path.join(os.tmpdir(), `smooth-turns-${os.userInfo().uid}`);
const WORKERS = 2;
const KINDS = ['work', 'measure'];

const isAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
};

/** Everybody with a place, first come first; the dead are cleared on the way. */
const readQueue = () =>
  fs.readdirSync(QUEUE).sort().flatMap((name) => {
    const [at, pid, kind] = name.split('.');
    if (isAlive(Number(pid))) return [{ name, at, pid: Number(pid), kind }];
    fs.rmSync(path.join(QUEUE, name), { force: true });
    return [];
  });

/** Whether `mine` may start: those ahead of it are the only ones that count. */
const mayStart = (queue, mine) => {
  const ahead = queue.slice(0, queue.findIndex(({ name }) => name === mine));
  return mine.endsWith('.measure') ? ahead.length === 0 : ahead.length < WORKERS && ahead.every(({ kind }) => kind === 'work');
};

/** Waits for a turn and holds it until this process ends. Inside another's turn there is nothing to wait for. */
const takeTurn = async (kind) => {
  const held = process.env.SMOOTH_TURN;
  if (held === 'measure' || held === kind) return;
  if (held) throw new Error('A measurement runs alone, and this one is inside a `turn.js work`: start it with `turn.js measure`');
  fs.mkdirSync(QUEUE, { recursive: true, mode: 0o700 });
  const mine = `${process.hrtime.bigint().toString().padStart(20, '0')}.${process.pid}.${kind}`;
  fs.writeFileSync(path.join(QUEUE, mine), '');
  process.on('exit', () => fs.rmSync(path.join(QUEUE, mine), { force: true }));

  const queued = Date.now();
  while (!mayStart(readQueue(), mine)) await new Promise((resolve) => setTimeout(resolve, 500));
  const waited = Math.round((Date.now() - queued) / 1000);
  if (waited > 0) console.error(`turn: waited ${waited} s to ${kind}`);
  process.env.SMOOTH_TURN = kind;
};

const main = async ([kind, dashes, command, ...args]) => {
  if (!KINDS.includes(kind) || dashes !== '--' || !command) throw new Error('usage: turn.js work|measure -- <command...>');
  let child = null;
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => (child ? child.kill(signal) : process.exit(1)));
  await takeTurn(kind);
  child = spawn(command, args, { stdio: 'inherit' });
  process.exitCode = await new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => resolve(code ?? 1));
  });
};

if (require.main === module) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}

module.exports = { mayStart, takeTurn };
