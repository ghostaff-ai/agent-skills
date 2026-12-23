// The smooth-app tools: what counts as an improvement, which config is refused, and that two clones can never both hold one claim. The claims
// run against a real git remote (a bare repo on disk), because the guarantee is
// the push's, not ours.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { CLAIM_HOURS, createStore, nameProblem, release, take } = require('../smooth/claim.js');
const { compare, judge } = require('../smooth/compare.js');
const { loadConfig, problemsOf } = require('../smooth/config.js');
const { centreOf } = require('../smooth/measure.js');

const makeTmpDir = (prefix) => mkdtempSync(path.join(os.tmpdir(), prefix));

const metrics = (lateFrames) => ({
  lateFrames, worstMs: [20, 20, 20], frozenMs: [0, 0, 0], jsMs: [10, 10, 10], memoryMb: [300, 300, 300], javaMb: [50, 50, 50], views: [900, 900, 900],
});
const measured = (lateFrames, overrides = {}) => ({ flow: 'f', device: 'd', loads: [0.2, 0.3, 0.2], steps: [{ name: 's', ...metrics(lateFrames) }], ...overrides });

test('a change counts only when the runs do not overlap and it is big enough', () => {
  assert.equal(judge([40, 44, 50], [10, 12, 9], 3), 'better');
  assert.equal(judge([10, 12, 9], [40, 44, 50], 3), 'worse');
  assert.equal(judge([40, 44, 50], [30, 33, 41], 3), 'same', 'overlapping runs');
  assert.equal(judge([4, 4, 4], [3, 3, 3], 3), 'same', 'too small to matter');
  assert.equal(judge([4, null, 4], [0, 0, 0], 3), 'unmeasured', 'a hole is never an improvement');
});

test('compare reports each verdict, and refuses what cannot be compared', () => {
  assert.deepEqual(compare(measured([40, 44, 50]), measured([1, 2, 1])).verdicts, [{ step: 's', metric: 'lateFrames', verdict: 'better' }]);
  assert.throws(() => compare(measured([1, 1, 1]), measured([1, 1, 1], { device: 'other' })), /one device/);
  assert.throws(() => compare(measured([1, 1, 1]), measured([1, 1, 1], { flow: 'g' })), /Different flows/);
  assert.throws(() => compare(measured([1, 1, 1]), measured([1, 1, 1], { steps: [] })), /missing/);
  assert.throws(() => compare(measured([40]), measured([1])), /Fewer than 3 runs/);
});

test('times from a busy computer are not judged, sizes still are', () => {
  const sized = (loads, views) => {
    const result = measured(loads === null ? [90, 90, 90] : [1, 1, 1], { loads: loads ?? [0.2, 1.4, 0.3] });
    result.steps[0].views = views;
    return result;
  };
  const { verdicts } = compare(sized(null, [900, 900, 900]), sized([0.2, 0.2, 0.2], [400, 400, 400]));
  assert.deepEqual(verdicts.filter(({ verdict }) => verdict === 'better'), [{ step: 's', metric: 'views', verdict: 'better' }]);
  assert.equal(verdicts.find(({ metric }) => metric === 'lateFrames').verdict, 'unmeasured');
  const unknown = compare(measured([90, 90, 90], { loads: undefined }), measured([1, 1, 1]));
  assert.equal(unknown.verdicts.find(({ metric }) => metric === 'lateFrames').verdict, 'unmeasured');
});

test('a tap lands on the centre of its testID', () => {
  const xml = '<node resource-id="tab-a" bounds="[0,0][10,10]" /><node resource-id="tab" bounds="[100,200][300,260]" />';
  assert.deepEqual(centreOf(xml, 'tab'), [200, 230]);
  assert.equal(centreOf(xml, 'nope'), null);
});

const playable = () => ({
  package: 'com.example.app',
  commands: { build: 'make apk', device: 'make device' },
  pages: 'pages',
  login: { flow: 'login.yaml', signedOut: 'email' },
  flows: {
    home: { as: { EMAIL: 'a@example.com' }, open: [{ waitFor: 'home' }], code: ['pages'], steps: [{ name: 'open', do: { launch: true }, seconds: 5 }] },
  },
});

test('a config that could not be played is refused, naming what is wrong', () => {
  const root = makeTmpDir('smooth-config-');
  mkdirSync(path.join(root, 'pages'));
  writeFileSync(path.join(root, 'login.yaml'), '');
  assert.deepEqual(problemsOf(playable(), root), []);
  const broken = (change) => {
    const config = playable();
    change(config, config.flows.home);
    return problemsOf(config, root).join('\n');
  };
  assert.match(broken((config) => { config.package = undefined; }), /package/);
  assert.match(broken((config) => { config.commands = { build: 'x' }; }), /commands/);
  assert.match(broken((config) => { config.pages = 'nowhere'; }), /pages/);
  assert.match(broken((config) => { config.login.flow = 'nowhere.yaml'; }), /login\.flow/);
  assert.match(broken((config) => { config.flows = {}; }), /flows: none/);
  assert.match(broken((_, home) => { delete home.as; }), /home: as/);
  assert.match(broken((_, home) => { home.open = []; }), /waitFor/);
  assert.match(broken((_, home) => { home.code = ['gone.tsx']; }), /gone\.tsx/);
  assert.match(broken((_, home) => { home.steps.push(home.steps[0]); }), /share a name/);
  assert.match(broken((_, home) => { home.steps[0].do = { tap: 'a', key: 'b' }; }), /one of launch/);
  assert.match(broken((_, home) => { home.steps[0].seconds = 0; }), /seconds/);
  assert.equal(broken((config, home) => { delete config.login; delete home.as; }), '', 'an app with no sign-in needs neither');
});

test('the config is the working directory\'s repo\'s, not the one the script lives in', () => {
  const root = makeTmpDir('smooth-root-');
  execFileSync('git', ['init', '--quiet', root]);
  mkdirSync(path.join(root, '.agents'));
  mkdirSync(path.join(root, 'pages'));
  writeFileSync(path.join(root, 'login.yaml'), '');
  writeFileSync(path.join(root, '.agents/smooth.config.json'), JSON.stringify(playable()));
  const script = path.join(import.meta.dirname, '../smooth/measure.js');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  assert.equal(execFileSync('node', [script, 'check'], { cwd: path.join(root, 'pages'), encoding: 'utf8', env }).trim(), 'Playable: home');
  assert.throws(() => loadConfig(path.join(root, 'pages')), /ENOENT/);
});

test('one claim, two clones', async (t) => {
  const dir = makeTmpDir('smooth-claim-');
  // A hook runs this suite with GIT_DIR set, which would point every git here at the real repo.
  for (const key of Object.keys(process.env)) if (key.startsWith('GIT_')) delete process.env[key];
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'pipe' });
  git(dir, 'init', '--quiet', '--bare', 'origin.git');
  const clone = (who) => {
    git(dir, 'clone', '--quiet', 'origin.git', who);
    git(path.join(dir, who), 'config', 'user.name', who);
    git(path.join(dir, who), 'config', 'user.email', `${who}@example.com`);
    return createStore(path.join(dir, who));
  };
  const alvaro = clone('alvaro');
  const jaime = clone('jaime');
  const hours = (n) => Date.now() + n * 3600e3;

  await t.test('the second is refused and told who holds it', () => {
    assert.equal(take(alvaro, 'home').ok, true);
    const refused = take(jaime, 'home');
    assert.equal(refused.ok, false);
    assert.equal(refused.held.who, 'alvaro');
    assert.equal(take(jaime, 'component:TeamCard').ok, true, 'another name is free');
    assert.deepEqual(alvaro.read().map(({ name }) => name).sort(), ['component:TeamCard', 'home']);
  });

  await t.test('both read «free» at once: the push lets one through', () => {
    const [first, second] = [alvaro.commit(), jaime.commit()];
    assert.equal(alvaro.swap('race', first, ''), true);
    assert.equal(jaime.swap('race', second, ''), false);
  });

  await t.test('two takes in the same second are two different claims', () => {
    assert.notEqual(alvaro.commit(), alvaro.commit());
  });

  await t.test('a server that refuses the push is not «somebody holds it», and the claim is not forgotten', () => {
    assert.equal(take(alvaro, 'kept').ok, true);
    const hook = path.join(dir, 'origin.git/hooks/pre-receive');
    writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    assert.throws(() => take(jaime, 'free'));
    assert.throws(() => release(alvaro, 'kept'));
    rmSync(hook);
    assert.equal(release(alvaro, 'kept'), true);
  });

  await t.test('a ref this tool did not make holds its own name and breaks no other', () => {
    const cwd = path.join(dir, 'jaime');
    const tree = execFileSync('git', ['mktree'], { cwd, input: '', encoding: 'utf8' }).trim();
    const sha = execFileSync('git', ['commit-tree', tree, '-m', 'by hand'], { cwd, encoding: 'utf8' }).trim();
    git(cwd, 'push', '--quiet', 'origin', `${sha}:refs/claims/smooth/foreign`);
    assert.equal(take(alvaro, 'foreign').held.who, 'unknown');
    assert.equal(take(alvaro, 'other').ok, true);
  });

  await t.test('only its holder renews or releases it', () => {
    assert.equal(take(alvaro, 'home').action, 'renew');
    assert.equal(release(jaime, 'home'), false);
    assert.equal(release(alvaro, 'home'), true);
    assert.equal(take(jaime, 'home').ok, true);
  });

  await t.test('an expired claim is taken over, and its old holder cannot release the new one', () => {
    assert.equal(take(alvaro, 'home', hours(CLAIM_HOURS - 1)).ok, false);
    assert.equal(take(alvaro, 'home', hours(CLAIM_HOURS + 1)).action, 'take over');
    assert.equal(release(jaime, 'home'), false);
    assert.equal(alvaro.read().find(({ name }) => name === 'home').who, 'alvaro');
  });
});

test('a name nobody could hold is refused, so a typo never reads as a lock', () => {
  assert.equal(nameProblem('home', ['home']), null);
  assert.equal(nameProblem('component:TeamCard', []), null);
  assert.match(nameProblem('hmoe', ['home']), /neither a flow/);
  assert.match(nameProblem(undefined, ['home']), /neither a flow/);
});
