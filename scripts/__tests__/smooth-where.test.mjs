// scripts/smooth/where.js: which screens make people wait, read by the repo's own command.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const { envFor, main, parse, reader, stepsReader } = createRequire(import.meta.url)('../smooth/where.js');
const { tableOf, versusOf } = reader();

const row = (screen, contentP90, over = {}) => ({
  screen, side: 'all', openings: '900', people: '300', content_p50: '40', content_p90: String(contentP90), tap_people: '0', tap_p50: null, tap_p90: null, ...over,
});
const screens = (text) => text.split('\n').slice(1).map((line) => line.split(/\s/)[0]);

test('the slowest comes first, by the tap once enough people send it, and few people say nothing', () => {
  const text = tableOf([
    row('Quick', 100), row('Slow', 900), row('Lonely', 5000, { people: '19' }),
    row('HeavyToDraw', 50, { tap_people: '25', tap_p50: '700.4', tap_p90: '1500' }),
    row('FirstPhones', 60, { tap_people: '3', tap_p50: '9000', tap_p90: '9000' }),
  ]);
  assert.deepEqual(screens(text).slice(0, 4), ['HeavyToDraw', 'Slow', 'Quick', 'FirstPhones']);
  assert.match(text, /HeavyToDraw.* 700 +1500/);
  assert.doesNotMatch(text, /Lonely|9000/);
});

test('a repo that records one clock only still gets its table', () => {
  const text = tableOf([{ screen: 'Chat', openings: 50, people: 30, tap_people: 30, tap_p50: 400, tap_p90: 2000 }, { screen: 'Home', openings: 90, people: 40, content_p50: 100, content_p90: 300 }]);
  assert.deepEqual(screens(text).slice(0, 2), ['Chat', 'Home']);
  assert.match(text, /Chat +50 +30 +– +– +400 +2000/);
});

test('two versions are set side by side only where both have people', () => {
  const text = versusOf([
    row('Profile', 900, { side: 'before' }), row('Profile', 300, { side: 'after' }),
    row('Home', 900, { side: 'before' }), row('Home', 300, { side: 'after', people: '4' }),
    row('New', 300, { side: 'after' }),
  ]);
  assert.match(text, /Profile +300→300 +40→40 +900→300/);
  assert.doesNotMatch(text, /Home|New/);
  assert.throws(() => versusOf([row('Home', 1, { side: 'before' })]), /No screen has 20 people/);
});

test('what reaches the repo\'s command is checked first: a version is never a piece of a query', () => {
  assert.deepEqual(envFor({}), { SMOOTH_DAYS: '21', SMOOTH_BEFORE: '', SMOOTH_AFTER: '' });
  assert.deepEqual(envFor({ days: '7', before: '0.47', after: '0.48.1' }), { SMOOTH_DAYS: '7', SMOOTH_BEFORE: '0.47', SMOOTH_AFTER: '0.48.1' });
  assert.throws(() => envFor({ before: "0.4' OR 1=1", after: '0.48' }), /not a version/);
  assert.throws(() => envFor({ after: '0.48' }), /go together/);
  assert.throws(() => envFor({ days: 'x' }), /number of days/);
  assert.throws(() => envFor({ days: '7; drop' }), /number of days/);
  assert.throws(() => parse(['--dyas', '3']), /usage/);
  assert.deepEqual(parse(['--days', '7']), { days: '7' });
});

/** Runs where.js as the repo would, with what was printed and what the command was given. */
const whereIn = (config, argv, answer = '[]') => {
  const printed = [];
  const given = [];
  const [log, error] = [console.log, console.error];
  console.log = console.error = (text) => printed.push(text);
  try {
    const code = main(argv, { config, root: '/repo', exec: (...args) => { given.push(args); return answer; } });
    return { code, printed: printed.join('\n'), given };
  } finally {
    Object.assign(console, { log, error });
  }
};

test('a repo with no command is told so in plain words, and nothing is run', () => {
  const { code, printed, given } = whereIn({}, []);
  assert.equal(code, 2);
  assert.match(printed, /no `where\.command`/);
  assert.match(printed, /crashes and complaints/);
  assert.deepEqual(given, []);
});

test('the repo\'s command runs at its root with the days and versions, and its rows become the table', () => {
  const config = { where: { command: 'node waits.js', minPeople: 2, days: 30 } };
  const rows = JSON.stringify([{ screen: 'Chat', openings: 9, people: 3, content_p50: 10, content_p90: 20 }]);
  const { code, printed, given: [[shell, args, options]] } = whereIn(config, [], rows);
  assert.equal(code, 0);
  assert.match(printed, /Chat +9 +3 +10 +20/);
  assert.deepEqual([shell, args, options.cwd, options.env.SMOOTH_DAYS], ['sh', ['-c', 'node waits.js'], '/repo', '30']);
  assert.equal(whereIn(config, ['--days', '5'], rows).given[0][2].env.SMOOTH_DAYS, '5', 'what is typed wins over the config');
  assert.throws(() => whereIn(config, [], 'Waiting on bqjob…'), /did not print JSON/);
  assert.throws(() => whereIn(config, ['--before', '1.0', '--after', '1.1'], rows), /marks each row's `side`/);
});

test('an app that counts its waits in steps gets shares of its openings, the most slow waits first', () => {
  const rows = [
    { screen: 'quick', openings: 200, people: 30, waited: 10, slow: 0, left: 0 },
    { screen: 'chat', openings: 132, people: 25, waited: 60, slow: 13, left: 2 },
    { screen: 'often', openings: 400, people: 40, waited: 90, slow: 0 },
    { screen: 'lonely', openings: 9, people: 1, waited: 9, slow: 9, left: 0 },
  ];
  const text = stepsReader(20, 'over a second').tableOf(rows);
  assert.deepEqual(screens(text).slice(0, 3), ['chat', 'often', 'quick']);
  assert.match(text, /chat +132 +25 +60 \(45%\) +13 \(10%\) +2/);
  assert.match(text, /slow: over a second/);
  assert.doesNotMatch(text, /lonely/);
  const versus = stepsReader(20).versusOf([{ ...rows[1], side: 'before' }, { ...rows[1], side: 'after', waited: 20, slow: 1 }]);
  assert.match(versus, /chat +25→25 +132→132 +60 \(45%\)→20 \(15%\) +13 \(10%\)→1 \(1%\)/);

  const config = { where: { command: 'node waits.js', minPeople: 2, slow: 'over a second' } };
  const { printed } = whereIn(config, [], JSON.stringify(rows));
  assert.match(printed, /chat +132 +25 +60 \(45%\)/, 'rows that say `waited` are read as steps');
  assert.doesNotMatch(printed, /content p50/);
});
