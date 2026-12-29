/**
 * Turns two measurements of one flow into a verdict per step.
 *
 * Every number is a list, one per play. A change counts only when the plays do
 * not overlap (the worst «after» beats the best «before», or the reverse) AND
 * it is big enough to matter: noisy plays always differ a little, and a loop
 * that keeps noise as progress never ends. Five plays a side: three against
 * three fall apart by chance one time in ten per number, five against five one
 * in 126. Times measured on a busy computer are not judged at all: the first
 * pass read other sessions' builds as a 90% win.
 *
 * `noiseOf` is the same rule turned on one build played against itself: what it
 * calls a change there, this computer invented.
 */

/**
 * Per metric: what it is called, and the smallest move worth acting on. A device
 * measures some of them: frames, Java and views are Android's, the threads' longest
 * stretch without a rest is a Simulator's (ios.js).
 */
const METRICS = {
  // The only one a person counts. A step that opens no screen has none.
  waitMs: { label: 'wait ms', floor: 50, timed: true, optional: true },
  lateFrames: { label: 'late frames', floor: 3, timed: true },
  worstMs: { label: 'worst ms', floor: 17, timed: true },
  frozenMs: { label: 'frozen ms', floor: 50, timed: true },
  // Never judged: an emulator goes in and out of it between two plays of one build.
  screenWaitMs: { label: 'screen wait', floor: Infinity, timed: true },
  jsMs: { label: 'JS ms', floor: 100, timed: true },
  jsStuckMs: { label: 'JS stuck ms', floor: 50, timed: true },
  mainMs: { label: 'main ms', floor: 100, timed: true },
  mainStuckMs: { label: 'main stuck ms', floor: 50, timed: true },
  memoryMb: { label: 'MB', floor: 15 },
  javaMb: { label: 'Java MB', floor: 5 },
  views: { label: 'views', floor: 50 },
  // Counted by network.js, where the config has `network`: what the step asked its server for.
  requests: { label: 'requests', floor: 2 },
  netKb: { label: 'net KB', floor: 10 },
};

const MIN_RUNS = 5;
/** What measurements from before 2026-12-29 have: `compare --runs 3` still reads them, and says what that is worth. */
const OLD_RUNS = 3;
/** Load per core at the start of a play above which its times are the computer's, not the app's. */
const BUSY_LOAD = 0.75;

/** Null in every play: the step has no such thing. In some of them: a play that went wrong. */
const isAbsent = (values) => !values || values.every((value) => value === null);

const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

const judge = (before, after, floor) => {
  if ([...before, ...after].some((value) => !Number.isFinite(value))) return 'unmeasured';
  if (Math.abs(median(after) - median(before)) < floor) return 'same';
  if (Math.max(...after) < Math.min(...before)) return 'better';
  if (Math.min(...after) > Math.max(...before)) return 'worse';
  return 'same';
};

/** The metrics these measurements hold, in one order. */
const metricsOf = (...results) => Object.keys(METRICS).filter((key) => results.some(({ steps }) => steps.some((step) => !isAbsent(step[key]))));

/** A play that lost its number has no median to show. */
const shown = (values) => (values?.every(Number.isFinite) ? median(values) : '–');

const pad = (cells, first = 18) => cells.map((cell, i) => (i === 0 ? String(cell).padEnd(first) : String(cell).padStart(14))).join('');
/** Wide enough for the longest step's name, «(slow network)» included. */
const firstColumn = ({ steps }) => Math.max(18, ...steps.map(({ name }) => name.length + 2));

const table = (result) => {
  const keys = metricsOf(result);
  return [
    pad(['step', ...keys.map((key) => METRICS[key].label)], firstColumn(result)),
    ...result.steps.map((step) => pad([step.name, ...keys.map((key) => shown(step[key]))], firstColumn(result))),
  ].join('\n');
};

const isQuiet = (...results) => results.every(({ loads }) => loads?.length && loads.every((load) => load <= BUSY_LOAD));

/** What both must share, and how many plays each needs, before any of their numbers is set beside the other's. */
const checkPair = (before, after, minRuns) => {
  if (before.flow !== after.flow) throw new Error(`Different flows: ${before.flow} and ${after.flow}`);
  if (before.device !== after.device) {
    throw new Error(`Measured on ${before.device} and ${after.device}: numbers only compare on one device`);
  }
  if (!(minRuns >= OLD_RUNS)) throw new Error(`--runs ${minRuns}: fewer than ${OLD_RUNS} plays a side judge nothing`);
  const keys = metricsOf(before, after);
  const tooFew = (step, key) => !(step[key]?.length >= minRuns) && !(METRICS[key].optional && isAbsent(step[key]));
  if ([before, after].some(({ steps }) => steps.some((step) => keys.some((key) => tooFew(step, key))))) {
    throw new Error(`Fewer than ${minRuns} plays: noise would read as a change${minRuns > OLD_RUNS ? ` (a measurement from before five plays were asked for: \`compare … --runs ${OLD_RUNS}\`)` : ''}`);
  }
  return keys;
};

/**
 * One build played against itself, in turns: `first` and `second` are its two halves.
 * A metric is quiet when the rule finds no change in any step; `gaps` is how far the
 * two medians were anyway, which no real change can be told from.
 */
const noiseOf = (first, second, minRuns = MIN_RUNS) => {
  const keys = checkPair(first, second, minRuns);
  const quiet = isQuiet(first, second);
  const gaps = {};
  const rows = keys.map((key) => {
    const { label, floor, timed } = METRICS[key];
    let worst = { gap: 0, step: '' };
    let invented = 0;
    for (const step of first.steps) {
      const other = second.steps.find(({ name }) => name === step.name);
      if (!other) throw new Error(`Step "${step.name}" is missing from the second half`);
      if (isAbsent(step[key]) && isAbsent(other[key])) continue;
      const verdict = judge(step[key] ?? [null], other[key] ?? [null], floor);
      const gap = verdict === 'unmeasured' ? null : Math.abs(median(other[key]) - median(step[key]));
      (gaps[step.name] ??= {})[key] = gap;
      if (verdict === 'better' || verdict === 'worse') invented += 1;
      if (gap > worst.gap) worst = { gap, step: step.name };
    }
    const gapSaid = `widest gap ${worst.gap}${worst.step ? ` (${worst.step})` : ''}`;
    // A column `compare` never judges has nothing to be quiet for.
    if (!Number.isFinite(floor)) return { key, loud: false, text: `${label.padEnd(14)} ${'never judged'.padEnd(46)} ${gapSaid}` };
    const busy = timed && !quiet;
    let said = 'quiet';
    if (busy) said = 'NOT QUIET: the computer was busy';
    else if (invented) said = `NOT QUIET: ${invented} step${invented > 1 ? 's' : ''} changed with nothing changed`;
    return { key, loud: busy || invented > 0, text: `${label.padEnd(14)} ${said.padEnd(46)} ${gapSaid}, judged from ${floor}` };
  });
  const loud = rows.filter((row) => row.loud).map(({ key }) => key);
  const text = [
    'One build against itself. A column is quiet when this computer shows no change where there is none:',
    ...rows.map((row) => row.text),
    loud.length
      ? `Not quiet enough to judge: ${loud.map((key) => METRICS[key].label).join(', ')}. Stop what else runs here and check again; \`compare\` will not judge those columns with this check beside it.`
      : 'Quiet enough to judge every column.',
  ].join('\n');
  return { noise: { flow: first.flow, device: first.device, loud, gaps }, text };
};

/** `noise` is what `noiseOf` found on this device, when there is one. */
const compare = (before, after, { minRuns = MIN_RUNS, noise = null } = {}) => {
  const keys = checkPair(before, after, minRuns);
  if (noise && (noise.flow !== before.flow || noise.device !== before.device)) {
    throw new Error(`The noise check is of ${noise.flow} on ${noise.device}, not of ${before.flow} on ${before.device}`);
  }
  // No record of the load is no proof it was quiet.
  const quiet = isQuiet(before, after);
  const verdicts = [];
  const rows = before.steps.map((step) => {
    const next = after.steps.find(({ name }) => name === step.name);
    if (!next) throw new Error(`Step "${step.name}" is missing from the second measurement`);
    return pad([step.name, ...keys.map((key) => {
      const { floor, timed } = METRICS[key];
      if (isAbsent(step[key]) && isAbsent(next[key])) return '–';
      let verdict = (timed && !quiet) || isAbsent(step[key]) || isAbsent(next[key]) ? 'unmeasured' : judge(step[key], next[key], floor);
      if (verdict === 'better' || verdict === 'worse') {
        if (noise?.loud.includes(key)) verdict = 'unmeasured';
        // A move no bigger than the one build made against itself is that again.
        else if (Math.abs(median(next[key]) - median(step[key])) <= (noise?.gaps[step.name]?.[key] ?? -1)) verdict = 'same';
      }
      if (verdict !== 'same') verdicts.push({ step: step.name, metric: key, verdict });
      const mark = { better: ' +', worse: ' !', same: '', unmeasured: ' ?' }[verdict];
      return `${shown(step[key])}→${shown(next[key])}${mark}`;
    })], firstColumn(before));
  });
  const count = (kind) => verdicts.filter(({ verdict }) => verdict === kind).length;
  const inTurns = before.sitting && before.sitting === after.sitting;
  const text = [
    pad(['step', ...keys.map((key) => METRICS[key].label)], firstColumn(before)),
    ...rows,
    `+ better: ${count('better')}   ! worse: ${count('worse')}   ? unmeasured: ${count('unmeasured')}   (unmarked: within noise)`,
    ...(quiet ? [] : ['The computer was busy during one of the two: measure both again, in turns (`run --before A --after B`).']),
    ...(inTurns ? [] : ['These two were not played in turns, so whatever changed on the computer between them reads as a change: `run --before A --after B` plays before, after, before, after…']),
    ...(minRuns < MIN_RUNS ? [`Judged from ${minRuns} plays a side: that few fall apart by chance one time in ten per number (one in 126 with ${MIN_RUNS}).`] : []),
    noise
      ? `Noise check used${noise.loud.length ? `: ${noise.loud.map((key) => METRICS[key].label).join(', ')} not judged, this computer moves them by itself` : ': every column was quiet'}.`
      : 'No noise check beside these: `measure noise` plays one build against itself and says which columns this computer can judge.',
  ].join('\n');
  return { verdicts, text };
};

module.exports = { BUSY_LOAD, MIN_RUNS, compare, judge, median, noiseOf, table };
