// Tests for scripts/pr-land-bg.sh against real processes and a real, private tmux
// server. The "landers" are idle scripts these tests start, and stop by pid.
//
// `--kill` may only ever reach the lander of the worktree it runs in: every worktree
// on a machine runs its own, and one stopped by mistake looks like a finished run.
//
// A tmux server keeps the working directory it started in for good. Once that
// directory is deleted (a worktree reaped by its own lander), `-c` no longer
// reaches new panes, and every lander started from that server dies on
// `uv_cwd: ENOENT` before it opens a PR.
//
// Run with: node --test scripts/__tests__/pr-land-bg.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'pr-land-bg.sh');
const hasTmux = spawnSync('tmux', ['-V']).status === 0;

test('lands from the worktree even when the tmux server lost its own directory', { skip: !hasTmux }, async (t) => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pr-land-bg-')));
  const socketDir = path.join(base, 'tmux');
  const bin = path.join(base, 'bin');
  const repo = path.join(base, 'repo');
  const gone = path.join(base, 'gone');
  const seen = path.join(base, 'seen');
  for (const dir of [socketDir, bin, repo, gone]) fs.mkdirSync(dir);

  const { TMUX: _ignored, ...parentEnv } = process.env;
  const env = { ...parentEnv, TMUX_TMPDIR: socketDir, PATH: `${bin}:${process.env.PATH}` };
  t.after(() => {
    spawnSync('tmux', ['kill-server'], { env });
    fs.rmSync(base, { recursive: true, force: true });
  });

  fs.writeFileSync(path.join(bin, 'pnpm'), `#!/bin/sh\npwd -P > '${seen}'\n`, { mode: 0o755 });
  spawnSync('git', ['init', '-q'], { cwd: repo });
  spawnSync('git', ['-c', 'user.email=t@x', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'x'], { cwd: repo });

  assert.equal(spawnSync('tmux', ['new-session', '-d', '-s', 'keeper'], { cwd: gone, env }).status, 0);
  fs.rmdirSync(gone);

  const run = spawnSync('bash', [SCRIPT], { cwd: repo, env, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);

  const deadline = Date.now() + 10_000;
  while (!fs.existsSync(seen) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  assert.equal(fs.readFileSync(seen, 'utf8').trim(), repo);
});

// ---------------------------------------------------------------------------
// --status, --kill and the launch guard, on whatever `bash` is first in the PATH:
// 3.2 with no /proc on a Mac, 4 or 5 with /proc on Linux.
// ---------------------------------------------------------------------------

const git = (cwd, ...args) => {
  const r = spawnSync('git', ['-c', 'user.email=t@x', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
};

/** A throwaway folder with a private tmux socket; everything started in it is stopped by pid. */
function sandbox(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'land-bg-')));
  fs.mkdirSync(path.join(base, 'tmux'));
  fs.mkdirSync(path.join(base, 'bin'));
  const { TMUX: _ignored, ...parentEnv } = process.env;
  const env = { ...parentEnv, TMUX_TMPDIR: path.join(base, 'tmux'), PATH: `${path.join(base, 'bin')}:${process.env.PATH}` };
  const children = [];
  t.after(() => {
    for (const child of children) child.kill('SIGKILL');
    if (hasTmux) spawnSync('tmux', ['kill-server'], { env });
    fs.rmSync(base, { recursive: true, force: true });
  });
  return {
    base,
    env,
    repo(name) {
      const root = path.join(base, name);
      fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
      fs.writeFileSync(path.join(root, 'scripts', 'pr-land.js'), 'setInterval(() => {}, 1000);\n');
      git(root, 'init', '-q');
      git(root, 'add', 'scripts/pr-land.js');
      git(root, 'commit', '-q', '-m', 'x');
      return root;
    },
    stub(name, body) {
      fs.writeFileSync(path.join(base, 'bin', name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    },
    async start(cwd, cmd, args) {
      const child = spawn(cmd, args, { cwd, stdio: 'ignore' });
      children.push(child);
      await new Promise((resolve, reject) => child.once('spawn', resolve).once('error', reject));
      return child;
    },
    run: (cwd, ...args) => spawnSync('bash', [SCRIPT, ...args], { cwd, env, encoding: 'utf8' }),
  };
}

const lander = (box, cwd) => box.start(cwd, process.execPath, ['scripts/pr-land.js']);
const running = (child) => child.exitCode === null && child.signalCode === null;
async function until(what, predicate) {
  const deadline = Date.now() + 10_000;
  while (!predicate()) {
    if (Date.now() > deadline) assert.fail(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

test('--status lists this worktree\'s lander and nobody else\'s; --kill stops that one alone', async (t) => {
  const box = sandbox(t);
  const here = box.repo('here');
  const elsewhere = box.repo('elsewhere');
  const mine = await lander(box, here);
  const theirs = await lander(box, elsewhere);
  // Run here and name the script, but are not landers: an agent's prompt looks like this.
  const mention = await box.start(here, process.execPath, ['-e', 'setInterval(() => {}, 1000)', 'about scripts/pr-land.js']);
  const quoted = await box.start(here, process.execPath, ['-e', 'setInterval(() => {}, 1000)', 'scripts/pr-land.js']);
  const inline = await box.start(here, process.execPath, ['--eval=setInterval(()=>{},1000)', 'scripts/pr-land.js']);
  const printed = await box.start(here, process.execPath, ['--print', '--eval=setInterval(()=>{},1000)', 'scripts/pr-land.js']);

  const status = box.run(here, '--status');
  assert.equal(status.status, 0, status.stderr);
  const listed = status.stdout.split('\n').slice(1).filter(Boolean).map((l) => Number(l.trim().split(/\s+/)[0]));
  assert.deepEqual(listed, [mine.pid]);

  const kill = box.run(here, '--kill');
  assert.equal(kill.status, 0, kill.stderr);
  assert.match(kill.stdout, new RegExp(`stopped ${mine.pid}\\b`));
  await until('the lander stops', () => !running(mine));
  for (const other of [theirs, mention, quoted, inline, printed]) assert.ok(running(other), `${other.spawnargs.join(' ')} was stopped`);

  const after = box.run(here, '--status');
  assert.equal(after.status, 1, after.stderr);
  assert.match(after.stdout, /no lander running/);
});

test('node running code of its own is not a lander, however the flag is spelled', async (t) => {
  const box = sandbox(t);
  const here = box.repo('here');
  // A process of this worktree's, whose command line `ps` reports as each of these.
  const { pid } = await box.start(here, process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
  const statusOf = (args) => {
    box.stub('ps', `echo "${pid} $(id -u) node ${args}"`);
    return box.run(here, '--status').status;
  };
  for (const flags of ['', '--no-warnings ', '--title=--eval ', '--env-file=.env --no-warnings ']) {
    assert.equal(statusOf(`${flags}scripts/pr-land.js`), 0, `a lander: node ${flags}`);
  }
  assert.equal(statusOf('scripts/pr-land.js --eval=x'), 0, "a flag after the script is the script's");
  for (const flags of [
    '--eval=f()', '--eval f()', '-e f()', '--print=f()', '--print f()', '-p f()', '-pe f()',
    '--print --eval=f()', '-p --eval=f()', '--input-type=module --eval=f()', '--eval=f() --no-warnings',
    '--title=scripts/pr-land.js --eval=f()', '--interactive', '-i',
  ]) {
    assert.equal(statusOf(`${flags} scripts/pr-land.js`), 1, `not a lander: node ${flags}`);
  }
});

test('with no lander, --status exits 1 and --kill has nothing to do', (t) => {
  const box = sandbox(t);
  const here = box.repo('here');
  assert.equal(box.run(here, '--status').status, 1);
  const kill = box.run(here, '--kill');
  assert.equal(kill.status, 0, kill.stderr);
  assert.match(kill.stdout, /no lander of this worktree to kill/);
});

test('a lander that ignores TERM is stopped with KILL', async (t) => {
  const box = sandbox(t);
  const here = box.repo('here');
  const ready = path.join(box.base, 'ready');
  fs.writeFileSync(path.join(here, 'scripts', 'pr-land.js'),
    `process.on('SIGTERM', () => {}); require('fs').writeFileSync(${JSON.stringify(ready)}, ''); setInterval(() => {}, 1000);\n`);
  const mine = await lander(box, here);
  await until('the lander ignores TERM', () => fs.existsSync(ready));
  const kill = box.run(here, '--kill');
  assert.equal(kill.status, 0, kill.stderr);
  await until('the lander stops', () => !running(mine));
  assert.equal(mine.signalCode, 'SIGKILL');
});

test('a worktree nested in this one is another worktree: its lander is left alone', async (t) => {
  const box = sandbox(t);
  const main = box.repo('main');
  git(main, 'worktree', 'add', '-q', '-b', 'nested', '.claude/worktrees/nested');
  const nested = path.join(main, '.claude/worktrees/nested');
  const theirs = await lander(box, nested);

  assert.equal(box.run(main, '--status').status, 1);
  assert.match(box.run(main, '--kill').stdout, /no lander of this worktree to kill/);
  assert.ok(running(theirs));
  assert.equal(box.run(nested, '--status').status, 0, 'its own worktree does see it');
});

test('a worktree whose path has spaces, accents and a backslash is still recognised, in any locale', async (t) => {
  const box = sandbox(t);
  const here = box.repo('año nuevo \\x41');
  const mine = await lander(box, here);
  for (const locale of ['C', 'en_US.UTF-8']) {
    box.env.LC_ALL = locale;
    const status = box.run(here, '--status');
    assert.equal(status.status, 0, `${locale}: ${status.stdout}${status.stderr}`);
  }
  assert.equal(box.run(here, '--kill').status, 0);
  await until('the lander stops', () => !running(mine));
});

test('a lander started by its full path, spaces included, or with node flags, is recognised', async (t) => {
  const box = sandbox(t);
  const here = box.repo('my repo');
  await box.start(here, process.execPath, [path.join(here, 'scripts/pr-land.js'), '--dry-run']);
  await box.start(here, process.execPath, ['--max-old-space-size=512', 'scripts/pr-land.js']);
  const status = box.run(here, '--status');
  assert.equal(status.stdout.trim().split('\n').length, 3, status.stdout + status.stderr);
});

test('a lander whose folder cannot be read is not guessed at: nothing stopped, nothing launched', async (t) => {
  const box = sandbox(t);
  const here = box.repo('here');
  const unknown = await lander(box, here);
  // What reads a process's folder: lsof on a Mac, readlink on Linux.
  box.stub('lsof', 'exit 1');
  box.stub('readlink', 'exit 1');

  for (const args of [['--status'], ['--kill'], []]) {
    const r = box.run(here, ...args);
    assert.equal(r.status, 3, `${args}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, new RegExp(`cannot tell whose[^]*\\b${unknown.pid}\\b`));
    assert.doesNotMatch(r.stdout, /no lander/);
  }
  assert.ok(running(unknown));
});

test('a lander that ends while it is being looked at is gone, not "cannot tell"', async (t) => {
  const box = sandbox(t);
  const here = box.repo('here');
  // `sleep` never collects its child, so the ended lander stays in the process table.
  const pidFile = path.join(box.base, 'pid');
  await box.start(here, 'sh', ['-c', `'${process.execPath}' scripts/pr-land.js & echo $! > '${pidFile}'; exec sleep 60`]);
  await until('the lander starts', () => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').endsWith('\n'));
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  process.kill(pid, 'SIGKILL');
  const stat = () => spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim();
  await until('the lander ends', () => stat().startsWith('Z'));

  // The list was read a moment before it ended.
  box.stub('ps', `case "$*" in -A*) echo "${pid} $(id -u) node scripts/pr-land.js" ;; *) PATH='${process.env.PATH}' exec ps "$@" ;; esac`);
  const r = box.run(here, '--status');
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /no lander running/);
});

test('a process list that cannot be read is an error, never "no lander"', (t) => {
  const box = sandbox(t);
  const here = box.repo('here');
  box.stub('ps', 'exit 1');
  for (const args of [['--status'], ['--kill'], []]) {
    const r = box.run(here, ...args);
    assert.equal(r.status, 3, `${args}: ${r.stdout}${r.stderr}`);
    assert.doesNotMatch(r.stdout, /no lander/);
  }
});

test('outside a repository nothing is matched', async (t) => {
  const box = sandbox(t);
  const theirs = await lander(box, box.repo('elsewhere'));
  const r = box.run(box.base, '--kill');
  await new Promise((done) => setTimeout(done, 200));
  assert.ok(running(theirs), `stopped somebody's lander: ${r.stdout}`);
  assert.notEqual(r.status, 0);
});

test('launch, status, a second launch refused, kill: the whole life of a lander', { skip: !hasTmux }, async (t) => {
  const box = sandbox(t);
  // A dot is legal in a folder and not in a tmux session name.
  const here = box.repo('fix-1.2');
  box.stub('pnpm', `exec '${process.execPath}' scripts/pr-land.js`);
  const sessions = () => spawnSync('tmux', ['list-sessions', '-F', '#{session_name}'], { env: box.env, encoding: 'utf8' }).stdout;

  const launch = box.run(here);
  assert.equal(launch.status, 0, launch.stderr);
  await until('the lander shows up', () => box.run(here, '--status').status === 0);
  const again = box.run(here);
  assert.equal(again.status, 1);
  assert.match(again.stderr, /already polling/);

  assert.match(sessions(), /land-fix-1/);
  assert.equal(box.run(here, '--kill').status, 0);
  assert.equal(box.run(here, '--status').status, 1);
  assert.doesNotMatch(sessions(), /land-/, 'its tmux session is gone');
});

test('--kill never closes the tmux session of a worktree with a longer or the same name', { skip: !hasTmux }, async (t) => {
  const box = sandbox(t);
  box.stub('pnpm', `exec '${process.execPath}' scripts/pr-land.js`);
  const here = box.repo('a/fix');
  // Started outside tmux, so there is no session of this worktree's to find.
  await lander(box, here);
  const others = [box.repo('a/fix-login'), box.repo('b/fix')];
  for (const other of others) {
    assert.equal(box.run(other).status, 0);
    await until('the other lander shows up', () => box.run(other, '--status').status === 0);
  }
  assert.equal(box.run(here, '--kill').status, 0);
  for (const other of others) assert.equal(box.run(other, '--status').status, 0, `${other} lost its lander`);
});
