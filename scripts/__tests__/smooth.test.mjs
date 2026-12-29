// The smooth-app tools: what counts as an improvement, whether this computer is quiet enough to say so, which config is refused, and that two clones can never both hold one claim. The claims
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
const { compare, judge, noiseOf } = require('../smooth/compare.js');
const { loadConfig, problemsOf } = require('../smooth/config.js');
const { centreOf } = require('../smooth/measure.js');

const makeTmpDir = (prefix) => mkdtempSync(path.join(os.tmpdir(), prefix));

const five = (value) => Array(5).fill(value);
const metrics = (lateFrames) => ({
  lateFrames, worstMs: five(20), frozenMs: five(0), jsMs: five(10), memoryMb: five(300), javaMb: five(50), views: five(900),
});
const QUIET = [0.2, 0.3, 0.2, 0.2, 0.3];
const measured = (lateFrames, overrides = {}) => ({ flow: 'f', device: 'd', sitting: 'one', loads: QUIET, steps: [{ name: 's', ...metrics(lateFrames) }], ...overrides });
const MANY = [40, 44, 50, 41, 47];
const FEW = [1, 2, 1, 2, 1];

test('a change counts only when the runs do not overlap and it is big enough', () => {
  assert.equal(judge(MANY, [10, 12, 9, 11, 10], 3), 'better');
  assert.equal(judge([10, 12, 9, 11, 10], MANY, 3), 'worse');
  assert.equal(judge(MANY, [30, 33, 41, 31, 30], 3), 'same', 'overlapping runs');
  assert.equal(judge(five(4), five(3), 3), 'same', 'too small to matter');
  assert.equal(judge([4, null, 4, 4, 4], five(0), 3), 'unmeasured', 'a hole is never an improvement');
});

test('compare reports each verdict, and refuses what cannot be compared', () => {
  assert.deepEqual(compare(measured(MANY), measured(FEW)).verdicts, [{ step: 's', metric: 'lateFrames', verdict: 'better' }]);
  assert.throws(() => compare(measured(FEW), measured(FEW, { device: 'other' })), /one device/);
  assert.throws(() => compare(measured(FEW), measured(FEW, { flow: 'g' })), /Different flows/);
  assert.throws(() => compare(measured(FEW), measured(FEW, { steps: [] })), /missing/);
});

test('five plays a side, and three only when asked for by name, said in the verdict', () => {
  const three = (lateFrames) => {
    const result = measured(lateFrames, { loads: [0.2, 0.2, 0.2] });
    for (const key of Object.keys(result.steps[0])) if (key !== 'name' && key !== 'lateFrames') result.steps[0][key] = result.steps[0][key].slice(0, 3);
    return result;
  };
  assert.throws(() => compare(three([40, 44, 50]), three([1, 2, 1])), /Fewer than 5 plays[^]*--runs 3/);
  assert.throws(() => compare(measured(MANY), three([1, 2, 1])), /Fewer than 5 plays/, 'one side of five is not enough');
  const old = compare(three([40, 44, 50]), three([1, 2, 1]), { minRuns: 3 });
  assert.deepEqual(old.verdicts, [{ step: 's', metric: 'lateFrames', verdict: 'better' }]);
  assert.match(old.text, /3 plays a side[^]*one time in ten/);
  assert.doesNotMatch(compare(measured(MANY), measured(FEW)).text, /one time in ten/);
  assert.throws(() => compare(three([40]), three([1]), { minRuns: 1 }), /judge nothing/);
  assert.throws(() => compare(three([40, 41]), three([1, 2]), { minRuns: 3 }), /Fewer than 3 plays/);
});

test('two measurements that were not played in turns are judged, and told what that leaves open', () => {
  assert.doesNotMatch(compare(measured(MANY), measured(FEW)).text, /not played in turns/);
  assert.match(compare(measured(MANY), measured(FEW, { sitting: 'two' })).text, /not played in turns[^]*--before A --after B/);
  assert.match(compare(measured(MANY, { sitting: undefined }), measured(FEW, { sitting: undefined })).text, /not played in turns/);
});

test('times from a busy computer are not judged, sizes still are', () => {
  const sized = (loads, views) => {
    const result = measured(loads === null ? five(90) : five(1), { loads: loads ?? [0.2, 1.4, 0.3, 0.2, 0.2] });
    result.steps[0].views = views;
    return result;
  };
  const { verdicts } = compare(sized(null, five(900)), sized(QUIET, five(400)));
  assert.deepEqual(verdicts.filter(({ verdict }) => verdict === 'better'), [{ step: 's', metric: 'views', verdict: 'better' }]);
  assert.equal(verdicts.find(({ metric }) => metric === 'lateFrames').verdict, 'unmeasured');
  const unknown = compare(measured(five(90), { loads: undefined }), measured(five(1)));
  assert.equal(unknown.verdicts.find(({ metric }) => metric === 'lateFrames').verdict, 'unmeasured');
});

test('compare judges what the device measured, and only that', () => {
  const onSimulator = (mainStuckMs) => ({ flow: 'f', device: 'd', loads: QUIET, steps: [{ name: 's', mainStuckMs, memoryMb: five(300) }] });
  const { verdicts, text } = compare(onSimulator([400, 420, 410, 405, 415]), onSimulator([90, 80, 100, 85, 95]));
  assert.deepEqual(verdicts, [{ step: 's', metric: 'mainStuckMs', verdict: 'better' }]);
  assert.doesNotMatch(text, /late frames/);
  const waiting = (screenWaitMs) => ({ flow: 'f', device: 'd', loads: QUIET, steps: [{ name: 's', screenWaitMs }] });
  assert.deepEqual(compare(waiting(five(900)), waiting(five(1))).verdicts, [], 'the wait for the screen is shown, never judged');
});

test('the wait is judged where there is one, and a play that lost it is a hole, not an improvement', () => {
  const waited = (waitMs) => measured(FEW, { steps: [{ name: 'open', ...metrics(FEW), waitMs }, { name: 'scroll', ...metrics(FEW), waitMs: five(null) }] });
  const SLOW = [700, 720, 690, 710, 705];
  const QUICK = [300, 310, 290, 305, 295];
  const { verdicts, text } = compare(waited(SLOW), waited(QUICK));
  assert.deepEqual(verdicts, [{ step: 'open', metric: 'waitMs', verdict: 'better' }]);
  assert.match(text, /scroll +– /);
  const holed = compare(waited(SLOW), waited([300, null, 290, 305, 295]));
  assert.equal(holed.verdicts[0].verdict, 'unmeasured');
  assert.match(holed.text, /open +705→– \?/);
  assert.equal(compare(waited(SLOW), waited(five(null))).verdicts[0].verdict, 'unmeasured');
  const older = measured(FEW, { steps: ['open', 'scroll'].map((name) => ({ name, ...metrics(FEW) })) });
  assert.equal(compare(older, waited(QUICK)).verdicts[0].verdict, 'unmeasured', 'a build that said nothing');
});

// ----- one build against itself: what this computer makes up -----

test('a computer that shows no change where there is none is quiet, column by column', () => {
  const { noise, text } = noiseOf(measured([40, 44, 50, 41, 47]), measured([42, 43, 49, 40, 46]));
  assert.deepEqual(noise.loud, []);
  assert.equal(noise.gaps.s.lateFrames, 1);
  assert.match(text, /late frames +quiet +widest gap 1 \(s\), judged from 3/);
  assert.match(text, /Quiet enough to judge every column/);
});

test('a column that changed with nothing changed is not quiet, and a busy computer quiets no time', () => {
  const drifted = noiseOf(measured(MANY), measured(FEW));
  assert.deepEqual(drifted.noise.loud, ['lateFrames']);
  assert.match(drifted.text, /late frames +NOT QUIET: 1 step changed with nothing changed/);
  assert.match(drifted.text, /Not quiet enough to judge: late frames/);
  const busy = noiseOf(measured(FEW, { loads: [0.2, 1.4, 0.2, 0.2, 0.2] }), measured(FEW));
  assert.deepEqual(busy.noise.loud, ['lateFrames', 'worstMs', 'frozenMs', 'jsMs'], 'sizes are still quiet');
  assert.throws(() => noiseOf(measured([1, 2, 1]), measured(FEW)), /Fewer than 5 plays/);
  const waiting = (screenWaitMs, loads) => ({ flow: 'f', device: 'd', loads, steps: [{ name: 's', screenWaitMs }] });
  const never = noiseOf(waiting(five(900), [1.4, 1.4, 1.4, 1.4, 1.4]), waiting(five(1), QUIET));
  assert.deepEqual(never.noise.loud, [], 'a column that is never judged is never loud');
  assert.match(never.text, /screen wait +never judged +widest gap 899/);
});

test('compare does not judge a column the noise check found loud, nor a move the same build made by itself', () => {
  const noise = (over) => ({ flow: 'f', device: 'd', loud: [], gaps: {}, ...over });
  assert.equal(compare(measured(MANY), measured(FEW), { noise: noise({ loud: ['lateFrames'] }) }).verdicts[0].verdict, 'unmeasured');
  const within = compare(measured(MANY), measured(FEW), { noise: noise({ gaps: { s: { lateFrames: 60 } } }) });
  assert.deepEqual(within.verdicts, [], 'the build moved 60 against itself: 43 is that again');
  const beyond = compare(measured(MANY), measured(FEW), { noise: noise({ gaps: { s: { lateFrames: 5 } } }) });
  assert.equal(beyond.verdicts[0].verdict, 'better');
  assert.match(beyond.text, /Noise check used: every column was quiet/);
  assert.match(compare(measured(MANY), measured(FEW)).text, /No noise check beside these: `measure noise`/);
  assert.throws(() => compare(measured(MANY), measured(FEW), { noise: noise({ device: 'other' }) }), /noise check is of f on other/);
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
  assert.match(broken((_, home) => { home.steps[0].do = { key: 'KEYCODE_BACK', ios: { tpa: 'back' } }; }), /ios: one of launch/);
  assert.match(broken((_, home) => { home.steps[0].seconds = 0; }), /seconds/);
  assert.match(broken((_, home) => { home.steps[0].do = { scroll: 0 }; }), /negative to go up/);
  assert.match(broken((_, home) => { home.steps[0].do = { swipe: { on: 'rail' } }; }), /swipe/);
  assert.equal(broken((_, home) => { home.steps[0].do = { swipe: { on: 'rail', times: 2 } }; home.steps.push({ name: 'up', do: { scroll: -3 }, seconds: 2 }); }), '');
  assert.match(broken((config) => { config.ready = { tag: 'App' }; }), /ready\.match/);
  assert.match(broken((config) => { config.where = {}; }), /where\.command/);
  assert.match(broken((config) => { config.ios = { package: 'com.example.ios' }; }), /ios\.install/);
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

test('a flow may live in a file of its own, beside the ones in the config, and never in both', () => {
  const root = makeTmpDir('smooth-flows-');
  mkdirSync(path.join(root, '.agents/smooth'), { recursive: true });
  mkdirSync(path.join(root, 'pages'));
  writeFileSync(path.join(root, 'login.yaml'), '');
  const config = playable();
  const { home } = config.flows;
  writeFileSync(path.join(root, '.agents/smooth.config.json'), JSON.stringify(config));
  writeFileSync(path.join(root, '.agents/smooth/profile.json'), JSON.stringify(home));
  writeFileSync(path.join(root, '.agents/smooth/notes.md'), 'not a flow');
  assert.deepEqual(Object.keys(loadConfig(root).flows), ['home', 'profile']);
  writeFileSync(path.join(root, '.agents/smooth.config.json'), JSON.stringify({ ...config, flows: undefined }));
  assert.deepEqual(Object.keys(loadConfig(root).flows), ['profile'], 'every flow in its own file');
  writeFileSync(path.join(root, '.agents/smooth/profile.json'), JSON.stringify({ ...home, steps: [] }));
  assert.throws(() => loadConfig(root), /profile: no steps/);
  writeFileSync(path.join(root, '.agents/smooth.config.json'), JSON.stringify(config));
  writeFileSync(path.join(root, '.agents/smooth/home.json'), JSON.stringify(home));
  assert.throws(() => loadConfig(root), /home: in the config's flows and in \.agents\/smooth\/home\.json/);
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
