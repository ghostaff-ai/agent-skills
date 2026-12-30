// Tests for scripts/prune-merged-worktrees.sh: it removes only a worktree that is
// clean AND whose branch is on origin/<base>, under <worktreesDir> only, and is a
// dry run unless --apply.
//
// Run with: node --test scripts/__tests__/prune-merged-worktrees.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'prune-merged-worktrees.sh');
const git = (cwd, ...args) => {
  const r = spawnSync('git', ['-c', 'user.email=t@x', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};

// A main checkout on <base> with an origin, and three worktrees: merged+clean,
// merged+dirty, unmerged.
function fixture({ base = 'develop', worktreesDir = '.claude/worktrees', config = false } = {}) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'prune-')));
  const origin = path.join(tmp, 'origin.git');
  const root = path.join(tmp, 'main');
  git(tmp, 'init', '-q', '--bare', '-b', base, origin);
  git(tmp, 'clone', '-q', origin, root);
  git(root, 'checkout', '-q', '-b', base);
  if (config) {
    fs.mkdirSync(path.join(root, '.agents'));
    fs.writeFileSync(path.join(root, '.agents/land.config.json'), JSON.stringify({ baseBranch: base }));
    fs.writeFileSync(path.join(root, '.agents/orchestrate.config.json'), JSON.stringify({ worktreesDir }));
    git(root, 'add', '.agents');
  }
  git(root, 'commit', '-q', '--allow-empty', '-m', 'base');
  git(root, 'push', '-q', 'origin', base);
  const add = (name, branch) => {
    const wt = path.join(root, worktreesDir, name);
    git(root, 'worktree', 'add', '-q', '-b', branch, wt, `origin/${base}`);
    fs.writeFileSync(path.join(wt, `${name}.txt`), 'x\n');
    git(wt, 'add', '.');
    git(wt, 'commit', '-q', '-m', name);
    return wt;
  };
  const merged = add('merged', 'feat/merged');
  const dirty = add('dirty', 'feat/dirty');
  const unmerged = add('unmerged', 'feat/unmerged');
  git(root, 'merge', '-q', '--no-ff', '-m', 'm1', 'feat/merged');
  git(root, 'merge', '-q', '--no-ff', '-m', 'm2', 'feat/dirty');
  git(root, 'push', '-q', 'origin', base);
  fs.writeFileSync(path.join(dirty, 'wip.txt'), 'unsaved\n');
  return { root, merged, dirty, unmerged };
}

const prune = (cwd, ...args) => spawnSync('bash', [SCRIPT, ...args], { cwd, encoding: 'utf8' });

test('a dry run removes nothing and says what it would do', () => {
  const f = fixture();
  const r = prune(f.root);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /WOULD\s+merged/);
  assert.match(r.stdout, /KEEP\s+dirty .*uncommitted/);
  assert.match(r.stdout, /KEEP\s+unmerged .*not on develop/);
  assert.ok(fs.existsSync(f.merged));
});

test('--apply removes only the clean, merged worktree — from inside a worktree too', () => {
  const f = fixture();
  const r = prune(f.unmerged, '--apply');
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!fs.existsSync(f.merged));
  assert.ok(fs.existsSync(path.join(f.dirty, 'wip.txt')), 'a dirty worktree keeps its work');
  assert.ok(fs.existsSync(f.unmerged));
  assert.match(git(f.root, 'branch', '--list', 'feat/merged'), /feat\/merged/, 'the branch is kept');
});

test('base branch and worktrees dir come from the repo config', () => {
  const f = fixture({ base: 'main', worktreesDir: 'wt', config: true });
  const r = prune(f.root, '--apply');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /not on main/);
  assert.ok(!fs.existsSync(f.merged));
});

test('a worktree outside the worktrees dir is never touched', () => {
  const f = fixture();
  const outside = path.join(path.dirname(f.root), 'sibling');
  git(f.root, 'worktree', 'add', '-q', '-b', 'feat/sibling', outside, 'origin/develop');
  const r = prune(f.root, '--apply');
  assert.equal(r.status, 0, r.stderr);
  assert.ok(fs.existsSync(outside));
  assert.doesNotMatch(r.stdout, /sibling/);
});

test('a status that cannot be read keeps the worktree', () => {
  const f = fixture();
  // The worktree's link to the repo is gone: `git status` fails there, and nothing says it is clean.
  const gitFile = path.join(f.merged, '.git');
  const link = fs.readFileSync(gitFile, 'utf8');
  fs.writeFileSync(gitFile, 'gitdir: /nowhere\n');
  const r = prune(f.root, '--apply');
  fs.writeFileSync(gitFile, link);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /KEEP\s+merged\s.*status unreadable/);
  assert.ok(fs.existsSync(path.join(f.merged, 'merged.txt')));
});

// `feat/sub`, merged into develop, checked out at `sub` with an initialized submodule `lib`.
function withSubmodule(f) {
  const lib = path.join(path.dirname(f.root), 'lib');
  fs.mkdirSync(lib);
  git(lib, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(lib, 'lib.txt'), 'x\n');
  git(lib, 'add', '.');
  git(lib, 'commit', '-q', '-m', 'lib');
  const wt = path.join(f.root, '.claude/worktrees/sub');
  git(f.root, 'worktree', 'add', '-q', '-b', 'feat/sub', wt, 'origin/develop');
  git(wt, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', lib, 'lib');
  git(wt, 'commit', '-q', '-m', 'sub');
  git(f.root, 'merge', '-q', '--no-ff', '-m', 'm3', 'feat/sub');
  git(f.root, 'push', '-q', 'origin', 'develop');
  return wt;
}

test('edits inside a submodule keep the worktree, even where the config tells status to ignore them', () => {
  const f = fixture();
  const wt = withSubmodule(f);
  git(f.root, 'config', 'submodule.lib.ignore', 'all');
  fs.writeFileSync(path.join(wt, 'lib/lib.txt'), 'edited, never committed\n');
  assert.equal(git(wt, 'status', '--porcelain'), '', 'a plain status calls it clean');

  const r = prune(f.root, '--apply');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /KEEP\s+sub\s.*uncommitted/);
  assert.equal(fs.readFileSync(path.join(wt, 'lib/lib.txt'), 'utf8'), 'edited, never committed\n');

  git(path.join(wt, 'lib'), 'checkout', '-q', '--', 'lib.txt');
  const again = prune(f.root, '--apply');
  assert.match(again.stdout, /REMOVED\s+sub\s/, 'clean, it goes, submodule and all');
  assert.ok(!fs.existsSync(wt));
});

// A git that speaks Spanish unless told otherwise, as it does under LANG=es_ES.UTF-8 where it
// ships that translation. A stand-in, so this fails on every machine and not only on those.
function spanishGit(f) {
  const bin = path.join(path.dirname(f.root), 'bin');
  const real = spawnSync('bash', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  fs.mkdirSync(bin);
  fs.writeFileSync(
    path.join(bin, 'git'),
    `#!/bin/bash
if [[ "$1 $2" != "worktree remove" || "\${LC_ALL:-}" == C ]]; then exec "${real}" "$@"; fi
LC_ALL=C "${real}" "$@" 2>/dev/null && exit 0
echo "fatal: árboles de trabajo conteniendo submódulos no pueden ser movidos o eliminados" >&2
exit 128
`,
    { mode: 0o755 }
  );
  const { LC_ALL: _unset, ...env } = process.env;
  return { ...env, PATH: `${bin}:${env.PATH}` };
}

test('a git that speaks another language: a clean submodule goes, any unsaved work inside one stays', () => {
  const f = fixture();
  const wt = withSubmodule(f);
  const env = spanishGit(f);
  const lib = path.join(wt, 'lib');
  const apply = () => spawnSync('bash', [SCRIPT, '--apply'], { cwd: f.root, encoding: 'utf8', env });
  const kept = (what) => {
    const r = apply();
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /KEEP\s+sub\s.*uncommitted/, what);
  };

  fs.writeFileSync(path.join(lib, 'lib.txt'), 'edited\n');
  kept('an edit');
  assert.equal(fs.readFileSync(path.join(lib, 'lib.txt'), 'utf8'), 'edited\n');

  git(lib, 'add', 'lib.txt');
  kept('a staged edit');
  assert.equal(git(lib, 'show', ':lib.txt'), 'edited');

  git(lib, 'commit', '-q', '-m', 'only here');
  kept('a commit the worktree does not record');
  assert.equal(git(lib, 'log', '-1', '--format=%s'), 'only here');

  git(lib, 'push', '-q', 'origin', 'HEAD:refs/heads/shared');
  git(lib, 'checkout', '-q', 'HEAD~1');
  fs.writeFileSync(path.join(lib, 'new.txt'), 'untracked\n');
  kept('an untracked file');
  assert.equal(fs.readFileSync(path.join(lib, 'new.txt'), 'utf8'), 'untracked\n');

  fs.rmSync(path.join(lib, 'new.txt'));
  const r = apply();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /REMOVED\s+sub\s/, 'clean, it goes');
  assert.ok(!fs.existsSync(wt));
});

test('a commit or a stash that exists only inside a submodule keeps the worktree', () => {
  const f = fixture();
  const wt = withSubmodule(f);
  const lib = path.join(wt, 'lib');
  const kept = (what) => {
    assert.equal(git(wt, 'status', '--porcelain', '--ignore-submodules=none'), '', `status does not show ${what}`);
    const r = prune(f.root, '--apply');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /KEEP\s+sub\s.*unpushed commits or a stash/, what);
  };

  git(lib, 'checkout', '-q', '-b', 'wip');
  fs.writeFileSync(path.join(lib, 'lib.txt'), 'work\n');
  git(lib, 'commit', '-q', '-am', 'never pushed');
  git(lib, 'checkout', '-q', 'main');
  kept('a commit on another branch');
  assert.equal(git(lib, 'log', '-1', '--format=%s', 'wip'), 'never pushed');

  git(lib, 'push', '-q', 'origin', 'wip');
  fs.writeFileSync(path.join(lib, 'lib.txt'), 'later\n');
  git(lib, 'stash', '-q');
  kept('a stash');
  assert.match(git(lib, 'stash', 'list'), /stash@\{0\}/);

  git(lib, 'stash', 'drop', '-q');
  const r = prune(f.root, '--apply');
  assert.match(r.stdout, /REMOVED\s+sub\s/, 'pushed and with no stash, it goes');
  assert.ok(!fs.existsSync(wt));
});

test('a submodule that cannot be read keeps the worktree', () => {
  const f = fixture();
  const wt = withSubmodule(f);
  const gitDir = git(path.join(wt, 'lib'), 'rev-parse', '--absolute-git-dir');
  // A branch whose commit is missing: status still reads as clean, the branches cannot be listed.
  fs.writeFileSync(path.join(gitDir, 'refs/heads/broken'), `${'1'.repeat(40)}\n`);
  const r = prune(f.root, '--apply');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /KEEP\s+sub\s.*submodules unreadable/);
  assert.ok(fs.existsSync(path.join(wt, 'lib/lib.txt')));
});

test('a commit made with no branch in a submodule, which the merged branch records, keeps the worktree until it is pushed', () => {
  const f = fixture();
  const wt = withSubmodule(f);
  const lib = path.join(wt, 'lib');
  git(lib, 'checkout', '-q', '--detach');
  fs.writeFileSync(path.join(lib, 'lib.txt'), 'work\n');
  git(lib, 'commit', '-q', '-am', 'on no branch');
  git(wt, 'commit', '-q', '-am', 'record it');
  git(f.root, 'merge', '-q', '--no-ff', '-m', 'm4', 'feat/sub');
  git(f.root, 'push', '-q', 'origin', 'develop');
  assert.equal(git(wt, 'status', '--porcelain', '--ignore-submodules=none'), '', 'status calls it clean');

  const r = prune(f.root, '--apply');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /KEEP\s+sub\s.*unpushed commits or a stash/);
  assert.equal(git(lib, 'log', '-1', '--format=%s'), 'on no branch');

  git(lib, 'push', '-q', 'origin', 'HEAD:refs/heads/shared');
  assert.match(prune(f.root, '--apply').stdout, /REMOVED\s+sub\s/, 'pushed, it goes');
  assert.ok(!fs.existsSync(wt));
});
