#!/usr/bin/env node
/**
 * Who is making which flow smoother right now, across every machine.
 *
 * A claim is a git ref on origin, `refs/claims/smooth/<name>`, so two agents on
 * two computers cannot both hold it: the push that takes it is a lease on "no
 * such ref", and GitHub accepts one. A claim runs out after CLAIM_HOURS, so a
 * session that died blocks nobody for longer than that; `take` again renews it.
 *
 *   node scripts/smooth/claim.js list
 *   node scripts/smooth/claim.js take tournament            a flow of .agents/smooth.config.json
 *   node scripts/smooth/claim.js take component:TeamCard    a shared component a fix has to edit
 *   node scripts/smooth/claim.js release tournament
 *
 * Exit 0: done. 3: someone else holds it, pick another. 1: could not tell, so
 * do not start (origin unreachable, unknown flow).
 */
const { execFileSync } = require('child_process');
const { randomUUID } = require('crypto');
const fs = require('fs');
const path = require('path');
const { loadConfig } = require('./config.js');

const PREFIX = 'refs/claims/smooth/';
const CLAIM_HOURS = 8;
const EXIT_HELD = 3;

/** `component:TeamCard` → `component/TeamCard`: git refuses `:` in a ref. */
const refOf = (name) => PREFIX + name.replace(':', '/');
const nameOf = (ref) => ref.slice(PREFIX.length).replace(/^component\//, 'component:');

/** Null when `name` can be claimed, else why not. A typo would lock nothing and say it did. */
const nameProblem = (name, flows) => {
  if (/^component:[A-Za-z0-9_-]+$/.test(name || '')) return null;
  if (flows.includes(name)) return null;
  return `"${name || ''}" is neither a flow (${flows.join(', ')}) nor component:<Name>`;
};

/** What `take` does about the claim origin holds now (null: none). */
const decideTake = (held, mySha, now) => {
  if (!held) return { action: 'take', expect: '' };
  if (held.sha === mySha) return { action: 'renew', expect: held.sha };
  if (now - held.since > CLAIM_HOURS * 3600e3) return { action: 'take over', expect: held.sha };
  return { action: 'refuse' };
};

/** A ref some other tool left is still a claim, by nobody we know: it must not break every other one. */
const ownerOf = (body) => {
  try {
    const { who, where } = JSON.parse(body);
    return { who, where };
  } catch {
    return { who: 'unknown', where: 'not made by claim.js' };
  }
};

const describe = (claim, now) => {
  const hours = (now - claim.since) / 3600e3;
  const state = hours > CLAIM_HOURS ? 'expired' : `${(CLAIM_HOURS - hours).toFixed(1)} h left`;
  return `${claim.name}  ${claim.who}, ${claim.where}  (${state})`;
};

const createStore = (cwd = process.cwd()) => {
  const git = (args, options = {}) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], ...options }).trim();
  const minePath = path.resolve(cwd, git(['rev-parse', '--git-dir']), 'smooth-claims.json');
  const mine = () => (fs.existsSync(minePath) ? JSON.parse(fs.readFileSync(minePath, 'utf8')) : {});

  const read = () => {
    const lines = git(['ls-remote', 'origin', `${PREFIX}*`]).split('\n').filter(Boolean);
    if (lines.length === 0) return [];
    git(['fetch', '--quiet', '--no-tags', 'origin', ...lines.map((line) => line.split('\t')[1])]);
    return lines.map((line) => {
      const [sha, ref] = line.split('\t');
      const [seconds, body] = git(['show', '-s', '--format=%ct%x00%B', sha]).split('\0');
      return { ...ownerOf(body), name: nameOf(ref), sha, since: Number(seconds) * 1000 };
    });
  };

  /** Moves the ref from `expect` ('' = absent) to `sha` ('' = delete); false when somebody got there first. */
  const swap = (name, sha, expect) => {
    const ref = refOf(name);
    try {
      git(['push', '--quiet', `--force-with-lease=${ref}:${expect}`, 'origin', `${sha}:${ref}`]);
      return true;
    } catch (error) {
      if (/stale info|cannot lock ref|reference already exists/.test(String(error.stderr))) return false;
      throw error;
    }
  };

  const remember = (name, sha) => {
    const claims = mine();
    if (sha) claims[name] = sha;
    else delete claims[name];
    fs.writeFileSync(minePath, JSON.stringify(claims));
  };

  const commit = () => {
    const tree = git(['mktree'], { input: '' });
    // `id`: two equal commits are one sha, and git calls the second push up to date.
    const body = JSON.stringify({ id: randomUUID(), who: git(['config', 'user.name']), where: path.basename(git(['rev-parse', '--show-toplevel'])) });
    return git(['commit-tree', tree, '-m', body]);
  };

  return { read, swap, remember, commit, mine };
};

const take = (store, name, now = Date.now()) => {
  const held = store.read().find((claim) => claim.name === name) || null;
  const decision = decideTake(held, store.mine()[name], now);
  if (decision.action === 'refuse') return { ok: false, held };
  const sha = store.commit();
  if (!store.swap(name, sha, decision.expect)) {
    return { ok: false, held: store.read().find((claim) => claim.name === name) || null };
  }
  store.remember(name, sha);
  return { ok: true, action: decision.action };
};

const release = (store, name) => {
  const sha = store.mine()[name];
  if (!sha) return false;
  const released = store.swap(name, '', sha);
  store.remember(name, null);
  return released;
};

const main = ([command, name]) => {
  const store = createStore();
  const now = Date.now();
  if (command === 'list') {
    const claims = store.read();
    console.log(claims.length ? claims.map((claim) => describe(claim, now)).join('\n') : 'Nothing claimed.');
    return 0;
  }
  const { flows } = loadConfig();
  const problem = nameProblem(name, Object.keys(flows));
  if (!['take', 'release'].includes(command) || problem) {
    console.error(problem || 'usage: claim.js list | take <name> | release <name>');
    return 1;
  }
  if (command === 'release') {
    console.log(release(store, name) ? `Released ${name}.` : `${name} was not this worktree's to release.`);
    return 0;
  }
  const result = take(store, name, now);
  if (result.ok) {
    console.log(`Claimed ${name} (${result.action}), for ${CLAIM_HOURS} h.`);
    return 0;
  }
  console.error(`HELD: ${result.held ? describe(result.held, now) : name}. Pick another.`);
  return EXIT_HELD;
};

if (require.main === module) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(`claim.js could not tell who holds what, so nothing changed: ${error.stderr || error.message}`);
    process.exitCode = 1;
  }
}

module.exports = { CLAIM_HOURS, createStore, decideTake, describe, nameProblem, release, take };
