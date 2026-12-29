#!/usr/bin/env node
/**
 * Which screens make people wait, from the phones of the people who use the app.
 * Where a smoothness pass starts, and where it finds out whether it worked.
 *
 *   node scripts/smooth/where.js                               the last 21 days
 *   node scripts/smooth/where.js --before 0.47 --after 0.48    one version against another
 *
 * Where those waits are kept is each repo's own, so the reading is too: `where.command`
 * in .agents/smooth.config.json, run from the repo's root with SMOOTH_DAYS and, for two
 * versions, SMOOTH_BEFORE and SMOOTH_AFTER (checked here: a version is never a piece of a
 * query). It prints a JSON list, one row per screen, and per `side` («before», «after»)
 * with two versions:
 *
 *   { "screen", "side", "openings", "people",
 *     "content_p50", "content_p90",            from the screen being on until it has its content
 *     "tap_people", "tap_p50", "tap_p90" }     from the tap; leave them out where nothing records it
 *
 * Milliseconds, read-only, production only. A repo with no `where` records no waits yet.
 *
 * An app that records its waits in steps a person feels, not in milliseconds, prints in
 * their place how many of the openings waited: { "waited", "slow", "left" } (a wait was
 * shown at all; it passed the line the app calls slow; the person went away first).
 * `where.slow` in the config is that line in words, for the table's legend.
 */
const { execFileSync } = require('child_process');
const { loadConfig, repoRoot } = require('./config.js');

const DAYS = 21;
/** Fewer people than this and one bad phone moves the number. */
const MIN_PEOPLE = 20;
const VERSION = /^\d+\.\d+(\.\d+)?$/;

/** What the repo's command is told, each value checked: it will end up inside a query. */
const envFor = ({ days = DAYS, before, after }) => {
  if (Boolean(before) !== Boolean(after)) throw new Error('--before and --after go together');
  if (!(Number(days) > 0)) throw new Error(`"${days}" is not a number of days`);
  for (const version of [before, after]) {
    if (version && !VERSION.test(version)) throw new Error(`"${version}" is not a version like 0.48 or 0.48.1`);
  }
  return { SMOOTH_DAYS: String(Number(days)), SMOOTH_BEFORE: before ?? '', SMOOTH_AFTER: after ?? '' };
};

const pad = (cells, width = 16) => cells.map((cell, i) => (i === 0 ? String(cell).padEnd(28) : String(cell).padStart(width))).join('');
const ms = (value) => (value === null || value === undefined ? '–' : String(Math.round(Number(value))));

const HEADS = ['content p50', 'content p90', 'tap p50', 'tap p90'];

/** The table of all screens, or of two versions side by side. */
const reader = (minPeople = MIN_PEOPLE) => {
  const tapped = (row, key) => (row && Number(row.tap_people) >= minPeople ? ms(row[key]) : '–');
  const enough = (row) => row && Number(row.people) >= minPeople;
  const legend = [
    'content: from the screen being on until it has its content. It leaves out the time spent drawing the screen.',
    `tap: from the tap, the drawing included. The one that counts; «–» until ${minPeople} people send it.`,
    `Milliseconds; p90 is the slowest one opening in ten. Screens with under ${minPeople} people are left out.`,
  ];
  /** The slow tail, in the clock that counts wherever there is one. */
  const slowness = (row) => Number(tapped(row, 'tap_p90') === '–' ? row.content_p90 ?? 0 : row.tap_p90);

  const tableOf = (rows) => [
    pad(['screen', 'openings', 'people', ...HEADS]),
    ...rows
      .filter(enough)
      .sort((a, b) => slowness(b) - slowness(a))
      .map((row) => pad([row.screen, row.openings, row.people, ms(row.content_p50), ms(row.content_p90), tapped(row, 'tap_p50'), tapped(row, 'tap_p90')])),
    ...legend,
  ].join('\n');

  const versusOf = (rows) => {
    const side = (name) => new Map(rows.filter((row) => row.side === name).map((row) => [row.screen, row]));
    const [before, after] = [side('before'), side('after')];
    const both = [...after.values()].filter((row) => enough(row) && enough(before.get(row.screen)));
    if (both.length === 0) {
      throw new Error(`No screen has ${minPeople} people on each version yet: wait some days, or check both versions exist (and that \`where.command\` marks each row's \`side\`)`);
    }
    return [
      pad(['screen', 'people', ...HEADS]),
      ...both
        .sort((a, b) => slowness(b) - slowness(a))
        .map((row) => {
          const old = before.get(row.screen);
          return pad([
            row.screen, `${old.people}→${row.people}`,
            `${ms(old.content_p50)}→${ms(row.content_p50)}`, `${ms(old.content_p90)}→${ms(row.content_p90)}`,
            `${tapped(old, 'tap_p50')}→${tapped(row, 'tap_p50')}`, `${tapped(old, 'tap_p90')}→${tapped(row, 'tap_p90')}`,
          ]);
        }),
      ...legend,
    ].join('\n');
  };
  return { tableOf, versusOf };
};

/** Whether the repo counts waits in steps: its rows say how many openings waited, not for how long. */
const inSteps = (rows) => rows.some((row) => row.waited !== undefined);

const share = (count, of) => (Number(of) > 0 ? `${Number(count ?? 0)} (${Math.round((100 * Number(count ?? 0)) / Number(of))}%)` : String(Number(count ?? 0)));

/** Room for two shares side by side: «60 (45%)→20 (15%)». */
const WIDE = 24;

/** The same two tables for waits counted in steps: the screen with the most slow waits first, then the most waits. */
const stepsReader = (minPeople = MIN_PEOPLE, slow = 'slow') => {
  const enough = (row) => row && Number(row.people) >= minPeople;
  const worstFirst = (a, b) => Number(b.slow ?? 0) - Number(a.slow ?? 0) || Number(b.waited ?? 0) - Number(a.waited ?? 0);
  const legend = [
    `waited: openings that showed a wait at all, and their share of the openings. slow: ${slow}. left: the person went away before it showed.`,
    `Ordered by how many slow waits people sat through. Screens with under ${minPeople} people are left out.`,
  ];
  const tableOf = (rows) => [
    pad(['screen', 'openings', 'people', 'waited', 'slow', 'left']),
    ...rows.filter(enough).sort(worstFirst).map((row) => pad([row.screen, row.openings, row.people, share(row.waited, row.openings), share(row.slow, row.openings), Number(row.left ?? 0)])),
    ...legend,
  ].join('\n');
  const versusOf = (rows) => {
    const side = (name) => new Map(rows.filter((row) => row.side === name).map((row) => [row.screen, row]));
    const [before, after] = [side('before'), side('after')];
    const both = [...after.values()].filter((row) => enough(row) && enough(before.get(row.screen)));
    if (both.length === 0) {
      throw new Error(`No screen has ${minPeople} people on each version yet: wait some days, or check both versions exist (and that \`where.command\` marks each row's \`side\`)`);
    }
    return [
      pad(['screen', 'people', 'openings', 'waited', 'slow'], WIDE),
      ...both.sort(worstFirst).map((row) => {
        const old = before.get(row.screen);
        return pad([row.screen, `${old.people}→${row.people}`, `${old.openings}→${row.openings}`, `${share(old.waited, old.openings)}→${share(row.waited, row.openings)}`, `${share(old.slow, old.openings)}→${share(row.slow, row.openings)}`], WIDE);
      }),
      ...legend,
    ].join('\n');
  };
  return { tableOf, versusOf };
};

const parse = (argv) => {
  const options = {};
  for (let i = 0; i < argv.length; i += 2) {
    if (!['--days', '--before', '--after'].includes(argv[i]) || !argv[i + 1]) {
      throw new Error('usage: where.js [--days N] [--before 0.47 --after 0.48]');
    }
    options[argv[i].slice(2)] = argv[i + 1];
  }
  return options;
};

const NOT_HERE = [
  'This repo has no `where.command` in .agents/smooth.config.json, so nothing here can say which screens make people wait.',
  'Pick the flow by crashes and complaints, then by what is most used, then by the oldest page.',
  'To have it: the app records how long each screen takes to show its content, and `where.command` prints those waits (README.md, «Smoothness passes»).',
].join('\n');

/** Exit 2: there is nothing to read, which is not the same as the reading having failed. */
const main = (argv, { config = loadConfig(), exec = execFileSync, root = repoRoot() } = {}) => {
  const options = parse(argv);
  if (!config.where?.command) {
    console.error(NOT_HERE);
    return 2;
  }
  const env = envFor({ days: config.where.days, ...options });
  const said = exec('sh', ['-c', config.where.command], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 26, env: { ...process.env, ...env } });
  let rows;
  try {
    rows = JSON.parse(said);
  } catch {
    throw new Error(`\`where.command\` did not print JSON:\n${said.slice(0, 500)}`);
  }
  if (!Array.isArray(rows)) throw new Error('`where.command` must print a list of rows, one per screen');
  const { tableOf, versusOf } = inSteps(rows) ? stepsReader(config.where.minPeople, config.where.slow) : reader(config.where.minPeople);
  console.log(options.before ? versusOf(rows) : tableOf(rows));
  return 0;
};

if (require.main === module) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(error.stdout || error.message);
    process.exitCode = 1;
  }
}

module.exports = { MIN_PEOPLE, envFor, main, parse, reader, stepsReader };
