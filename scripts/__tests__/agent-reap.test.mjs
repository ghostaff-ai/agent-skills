// Tests for scripts/agent-reap.sh: it reaps only a clean worktree whose HEAD is on
// origin/<base>, and never with `git worktree remove --force`.
//
// Run with: node --test scripts/__tests__/agent-reap.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'agent-reap.sh');
const git = (cwd, ...args) => {
  const r = spawnSync('git', ['-c', 'user.email=t@x', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};

// A main checkout with an origin, and a worker worktree on its own branch.
function fixture() {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reap-')));
  const origin = path.join(tmp, 'origin.git');
  const root = path.join(tmp, 'main');
  git(tmp, 'init', '-q', '--bare', '-b', 'develop', origin);
  git(tmp, 'clone', '-q', origin, root);
  git(root, 'checkout', '-q', '-b', 'develop');
  git(root, 'commit', '-q', '--allow-empty', '-m', 'base');
  git(root, 'push', '-q', 'origin', 'develop');
  const wt = path.join(root, '.claude', 'worktrees', 'w1-thing');
  git(root, 'worktree', 'add', '-q', '-b', 'feat/thing', wt, 'origin/develop');
  fs.writeFileSync(path.join(wt, 'a.txt'), 'a\n');
  git(wt, 'add', 'a.txt');
  git(wt, 'commit', '-q', '-m', 'work');
  return { tmp, root, wt };
}

const reap = (cwd, ...args) => spawnSync('bash', [SCRIPT, ...args], { cwd, encoding: 'utf8' });
const merge = ({ root }) => {
  git(root, 'merge', '-q', '--no-ff', '-m', 'merge', 'feat/thing');
  git(root, 'push', '-q', 'origin', 'develop');
};

test('refuses a worktree whose work is not on origin/<base>, and touches nothing', () => {
  const f = fixture();
  try {
    const r = reap(f.root, 'w1-thing');
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.match(r.stderr, /not on origin\/develop/);
    assert.ok(fs.existsSync(f.wt));
  } finally {
    fs.rmSync(f.tmp, { recursive: true, force: true });
  }
});

test('refuses a dirty worktree even when its commits are merged', () => {
  const f = fixture();
  try {
    merge(f);
    fs.writeFileSync(path.join(f.wt, 'b.txt'), 'uncommitted\n');
    const r = reap(f.root, 'w1-thing');
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.match(r.stderr, /uncommitted changes/);
    assert.ok(fs.existsSync(path.join(f.wt, 'b.txt')));
  } finally {
    fs.rmSync(f.tmp, { recursive: true, force: true });
  }
});

test('dry run of a merged, clean worktree removes, prunes and deletes the branch with -d, never --force', () => {
  const f = fixture();
  try {
    merge(f);
    const r = reap(f.root, '--dry-run', 'w1-thing');
    assert.equal(r.status, 0, r.stderr);
    const out = r.stdout;
    assert.match(out, /rm -rf .*w1-thing/);
    assert.match(out, /worktree prune/);
    assert.match(out, /branch -d feat\/thing/);
    assert.doesNotMatch(out, /--force|branch -D|worktree remove/);
    assert.ok(fs.existsSync(f.wt), 'a dry run removes nothing');
  } finally {
    fs.rmSync(f.tmp, { recursive: true, force: true });
  }
});

test('a real reap of a merged, clean worktree leaves no worktree and no branch', () => {
  const f = fixture();
  try {
    merge(f);
    const r = reap(f.root, '--session', 'no-such-session-reap-test', 'w1-thing');
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!fs.existsSync(f.wt));
    assert.doesNotMatch(git(f.root, 'worktree', 'list'), /w1-thing/);
    assert.equal(git(f.root, 'branch', '--list', 'feat/thing'), '');
  } finally {
    fs.rmSync(f.tmp, { recursive: true, force: true });
  }
});

// The cleanup half, over stubs that log who ran them and from where. The lander script is the
// one beside agent-reap.sh; each worker carries its own slot script and an old lander script
// that cannot run here, committed so the worktree stays clean.
function withCleanupStubs(f, names) {
  const log = path.join(f.tmp, 'cleanup.log');
  const tools = path.join(f.tmp, 'tools');
  fs.mkdirSync(path.join(tools, 'lib'), { recursive: true });
  for (const file of ['agent-reap.sh', 'lib/submodule-work.sh']) {
    fs.copyFileSync(path.join(path.dirname(SCRIPT), file), path.join(tools, file));
  }
  fs.writeFileSync(path.join(tools, 'pr-land-bg.sh'),
    '#!/usr/bin/env bash\necho "lander $1 $PWD" >> "$REAP_TEST_LOG"\nexit "${REAP_TEST_LANDER_EXIT:-0}"\n', { mode: 0o755 });
  for (const name of names) {
    const wt = path.join(f.root, '.claude', 'worktrees', name);
    if (!fs.existsSync(wt)) git(f.root, 'worktree', 'add', '-q', '-b', `feat/${name}`, wt, 'origin/develop');
    fs.mkdirSync(path.join(wt, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(wt, 'scripts', 'pr-land-bg.sh'), '#!/usr/bin/env bash\necho "old lander script" >> "$REAP_TEST_LOG"\nexit 127\n', { mode: 0o755 });
    fs.writeFileSync(path.join(wt, 'scripts', 'agent-env.sh'), 'echo "slot $1 $PWD" >> "$REAP_TEST_LOG"\n');
    git(wt, 'add', 'scripts');
    git(wt, 'commit', '-q', '-m', `stubs for ${name}`);
    git(f.root, 'merge', '-q', '--no-ff', '-m', `merge ${name}`, git(wt, 'rev-parse', '--abbrev-ref', 'HEAD'));
  }
  git(f.root, 'push', '-q', 'origin', 'develop');
  const env = { ...process.env, REAP_TEST_LOG: log };
  const run = (...args) => spawnSync('bash', [path.join(tools, 'agent-reap.sh'), '--session', 'no-such-session-reap-test', ...args],
    { cwd: f.root, encoding: 'utf8', env });
  const lines = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : []);
  return { env, run, lines };
}

test('a reap stops the lander, then frees the slot, in the selected worktree only, before deleting it', () => {
  const f = fixture();
  try {
    const { run, lines } = withCleanupStubs(f, ['w1-thing', 'w2-other']);
    const other = path.join(f.root, '.claude', 'worktrees', 'w2-other');
    const r = run('w1-thing');
    assert.equal(r.status, 0, r.stderr);
    // Each stub ran from inside w1-thing, which proves the worktree still existed when it ran.
    assert.deepEqual(lines(), [`lander --kill ${f.wt}`, `slot --clean ${f.wt}`]);
    assert.ok(!fs.existsSync(f.wt));
    assert.ok(fs.existsSync(path.join(other, 'scripts', 'agent-env.sh')), 'the other worker is untouched');
    assert.notEqual(git(f.root, 'branch', '--list', 'feat/w2-other'), '');
  } finally {
    fs.rmSync(f.tmp, { recursive: true, force: true });
  }
});

test('a lander script that fails, whatever its exit code, stops the reap with nothing deleted', () => {
  const f = fixture();
  try {
    const { env, run, lines } = withCleanupStubs(f, ['w1-thing']);
    // 3: cannot tell whose a lander is. 1, 2, 127, 128: it did not get to look.
    for (const code of ['3', '1', '2', '127', '128']) {
      env.REAP_TEST_LANDER_EXIT = code;
      const r = run('w1-thing');
      assert.equal(r.status, 2, `exit ${code}: ${r.stdout}${r.stderr}`);
      assert.match(r.stderr, new RegExp(`REFUSED .*lander.*exit ${code}\\b`));
      assert.ok(fs.existsSync(path.join(f.wt, 'a.txt')));
      assert.notEqual(git(f.root, 'branch', '--list', 'feat/thing'), '');
    }
    assert.ok(lines().every((l) => l.startsWith('lander ')), 'its slot is not freed either');
    env.REAP_TEST_LANDER_EXIT = '0';
    assert.equal(run('w1-thing').status, 0);
    assert.ok(!fs.existsSync(f.wt));
  } finally {
    fs.rmSync(f.tmp, { recursive: true, force: true });
  }
});

test('with the real lander script: an unreadable lander stops the reap, a readable one is stopped and the reap goes on', async () => {
  const f = fixture();
  let lander;
  try {
    // As a consumer has it, plus an idle lander.
    fs.mkdirSync(path.join(f.wt, 'scripts'));
    fs.writeFileSync(path.join(f.wt, 'scripts/pr-land.js'), 'setInterval(() => {}, 1000);\n');
    fs.symlinkSync(path.join(path.dirname(SCRIPT), 'pr-land-bg.sh'), path.join(f.wt, 'scripts/pr-land-bg.sh'));
    git(f.wt, 'add', 'scripts');
    git(f.wt, 'commit', '-q', '-m', 'scripts');
    merge(f);
    lander = spawn(process.execPath, ['scripts/pr-land.js'], { cwd: f.wt, stdio: 'ignore' });
    const exited = new Promise((resolve) => lander.once('exit', resolve));
    await new Promise((resolve, reject) => lander.once('spawn', resolve).once('error', reject));

    // What reads a process's folder: lsof on a Mac, readlink on Linux.
    const bin = path.join(f.tmp, 'bin');
    fs.mkdirSync(bin);
    for (const name of ['lsof', 'readlink']) fs.writeFileSync(path.join(bin, name), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const args = [SCRIPT, '--session', 'no-such-session-reap-test', 'w1-thing'];
    const refused = spawnSync('bash', args,
      { cwd: f.root, encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
    assert.ok(fs.existsSync(path.join(f.wt, 'a.txt')), 'the worktree was deleted under a lander nobody could place');
    assert.equal(refused.status, 2, refused.stdout + refused.stderr);
    assert.match(refused.stderr, new RegExp(`cannot tell whose[^]*\\b${lander.pid}\\b[^]*REFUSED`));
    assert.equal(lander.exitCode ?? lander.signalCode, null, 'the lander still runs');

    const r = spawnSync('bash', args, { cwd: f.root, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    await exited;
    assert.ok(!fs.existsSync(f.wt));
  } finally {
    lander?.kill('SIGKILL');
    fs.rmSync(f.tmp, { recursive: true, force: true });
  }
});

test('a dry run and a refused reap run neither cleanup script', () => {
  const f = fixture();
  try {
    const { run, lines } = withCleanupStubs(f, ['w1-thing']);
    assert.equal(run('--dry-run', 'w1-thing').status, 0);
    fs.writeFileSync(path.join(f.wt, 'b.txt'), 'uncommitted\n');
    assert.equal(run('w1-thing').status, 2);
    assert.deepEqual(lines(), []);
    assert.ok(fs.existsSync(f.wt));
  } finally {
    fs.rmSync(f.tmp, { recursive: true, force: true });
  }
});

// The worker's branch gains an initialized submodule `lib`, and lands.
function mergeWithSubmodule(f) {
  const origin = path.join(f.tmp, 'lib');
  fs.mkdirSync(origin);
  git(origin, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(origin, 'lib.txt'), 'x\n');
  git(origin, 'add', '.');
  git(origin, 'commit', '-q', '-m', 'lib');
  git(f.wt, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', origin, 'lib');
  git(f.wt, 'commit', '-q', '-m', 'sub');
  merge(f);
  return path.join(f.wt, 'lib');
}

test('refuses while work exists only inside a submodule, and reaps once it does not', () => {
  const f = fixture();
  try {
    const lib = mergeWithSubmodule(f);
    const file = path.join(lib, 'lib.txt');
    const run = () => reap(f.root, '--session', 'no-such-session-reap-test', 'w1-thing');
    const refused = (pattern) => {
      const r = run();
      assert.equal(r.status, 2, r.stdout + r.stderr);
      assert.match(r.stderr, pattern);
    };

    git(f.root, 'config', 'submodule.lib.ignore', 'all');
    fs.writeFileSync(file, 'edited\n');
    assert.equal(git(f.wt, 'status', '--porcelain'), '', 'a plain status calls it clean');
    refused(/uncommitted changes/);
    assert.equal(fs.readFileSync(file, 'utf8'), 'edited\n');

    git(lib, 'stash', '-q');
    refused(/lib: stash@\{0\}/);
    assert.match(git(lib, 'stash', 'list'), /stash@\{0\}/);

    git(lib, 'checkout', '-q', '-b', 'wip');
    git(lib, 'stash', 'pop', '-q');
    git(lib, 'commit', '-q', '-am', 'never pushed');
    git(lib, 'checkout', '-q', 'main');
    refused(/lib: unpushed commit \w+ never pushed/);
    assert.equal(git(lib, 'log', '-1', '--format=%s', 'wip'), 'never pushed');

    git(lib, 'push', '-q', 'origin', 'wip');
    const r = run();
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!fs.existsSync(f.wt));
  } finally {
    fs.rmSync(f.tmp, { recursive: true, force: true });
  }
});

test('refuses over a commit made with no branch in a submodule, until it is pushed', () => {
  const f = fixture();
  try {
    const lib = mergeWithSubmodule(f);
    git(lib, 'checkout', '-q', '--detach');
    fs.writeFileSync(path.join(lib, 'lib.txt'), 'work\n');
    git(lib, 'commit', '-q', '-am', 'on no branch');
    git(f.wt, 'commit', '-q', '-am', 'record it');
    merge(f);
    assert.equal(git(f.wt, 'status', '--porcelain', '--ignore-submodules=none'), '', 'status calls it clean');

    const refused = reap(f.root, '--session', 'no-such-session-reap-test', 'w1-thing');
    assert.equal(refused.status, 2, refused.stdout + refused.stderr);
    assert.match(refused.stderr, /lib: unpushed commit \w+ on no branch/);
    assert.equal(git(lib, 'log', '-1', '--format=%s'), 'on no branch');

    git(lib, 'push', '-q', 'origin', 'HEAD:refs/heads/shared');
    const r = reap(f.root, '--session', 'no-such-session-reap-test', 'w1-thing');
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!fs.existsSync(f.wt));
  } finally {
    fs.rmSync(f.tmp, { recursive: true, force: true });
  }
});

test('refuses when a submodule cannot be read', () => {
  const f = fixture();
  try {
    const lib = mergeWithSubmodule(f);
    const gitDir = git(lib, 'rev-parse', '--absolute-git-dir');
    // A branch whose commit is missing: status still reads as clean, the branches cannot be listed.
    fs.writeFileSync(path.join(gitDir, 'refs/heads/broken'), `${'1'.repeat(40)}\n`);
    assert.equal(git(f.wt, 'status', '--porcelain', '--ignore-submodules=none'), '');
    const r = reap(f.root, 'w1-thing');
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.match(r.stderr, /submodule of .* cannot be read/);

    fs.writeFileSync(path.join(lib, '.git'), 'gitdir: /nowhere\n');
    const blind = reap(f.root, 'w1-thing');
    assert.equal(blind.status, 2, blind.stdout + blind.stderr);
    assert.match(blind.stderr, /cannot be read/);
    assert.ok(fs.existsSync(path.join(lib, 'lib.txt')));
  } finally {
    fs.rmSync(f.tmp, { recursive: true, force: true });
  }
});

test('works through the single symlink a consuming repo makes', () => {
  const f = fixture();
  try {
    merge(f);
    const link = path.join(f.root, 'scripts', 'agent-reap.sh');
    fs.mkdirSync(path.dirname(link));
    fs.symlinkSync(SCRIPT, link);
    const r = spawnSync('bash', ['scripts/agent-reap.sh', '--dry-run', 'w1-thing'], { cwd: f.root, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /rm -rf .*w1-thing/);
  } finally {
    fs.rmSync(f.tmp, { recursive: true, force: true });
  }
});
