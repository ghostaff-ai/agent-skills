/**
 * Turns two measurements of one flow into a verdict per step.
 *
 * Every number is a list, one per run. A change counts only when the runs do
 * not overlap (the worst «after» beats the best «before», or the reverse) AND
 * it is big enough to matter: three noisy runs always differ a little, and a
 * loop that keeps noise as progress never ends. Times measured on a busy computer
 * are not judged at all: the first pass read other sessions' builds as a 90% win.
 */

/** Per metric: what it is called, and the smallest move worth acting on. */
const METRICS = {
  lateFrames: { label: 'late frames', floor: 3, timed: true },
  worstMs: { label: 'worst ms', floor: 17, timed: true },
  frozenMs: { label: 'frozen ms', floor: 50, timed: true },
  jsMs: { label: 'JS ms', floor: 100, timed: true },
  memoryMb: { label: 'MB', floor: 15 },
  javaMb: { label: 'Java MB', floor: 5 },
  views: { label: 'views', floor: 50 },
};

const MIN_RUNS = 3;
/** Load per core at the start of a run above which its times are the computer's, not the app's. */
const BUSY_LOAD = 0.75;

const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

const judge = (before, after, floor) => {
  if ([...before, ...after].some((value) => !Number.isFinite(value))) return 'unmeasured';
  if (Math.abs(median(after) - median(before)) < floor) return 'same';
  if (Math.max(...after) < Math.min(...before)) return 'better';
  if (Math.min(...after) > Math.max(...before)) return 'worse';
  return 'same';
};

const pad = (cells) => cells.map((cell, i) => (i === 0 ? String(cell).padEnd(18) : String(cell).padStart(14))).join('');

const table = (result) => {
  const keys = Object.keys(METRICS);
  return [
    pad(['step', ...keys.map((key) => METRICS[key].label)]),
    ...result.steps.map((step) => pad([step.name, ...keys.map((key) => median(step[key]))])),
  ].join('\n');
};

const compare = (before, after) => {
  if (before.flow !== after.flow) throw new Error(`Different flows: ${before.flow} and ${after.flow}`);
  if (before.device !== after.device) {
    throw new Error(`Measured on ${before.device} and ${after.device}: numbers only compare on one device`);
  }
  if ([before, after].some(({ steps }) => steps.some(({ lateFrames }) => lateFrames.length < MIN_RUNS))) {
    throw new Error(`Fewer than ${MIN_RUNS} runs: noise would read as a change`);
  }
  // No record of the load is no proof it was quiet.
  const quiet = [before, after].every(({ loads }) => loads?.length && loads.every((load) => load <= BUSY_LOAD));
  const verdicts = [];
  const rows = before.steps.map((step) => {
    const next = after.steps.find(({ name }) => name === step.name);
    if (!next) throw new Error(`Step "${step.name}" is missing from the second measurement`);
    return pad([step.name, ...Object.entries(METRICS).map(([key, { floor, timed }]) => {
      const verdict = timed && !quiet ? 'unmeasured' : judge(step[key], next[key], floor);
      if (verdict !== 'same') verdicts.push({ step: step.name, metric: key, verdict });
      const mark = { better: ' +', worse: ' !', same: '', unmeasured: ' ?' }[verdict];
      return `${median(step[key])}→${median(next[key])}${mark}`;
    })]);
  });
  const count = (kind) => verdicts.filter(({ verdict }) => verdict === kind).length;
  const text = [
    pad(['step', ...Object.values(METRICS).map(({ label }) => label)]),
    ...rows,
    `+ better: ${count('better')}   ! worse: ${count('worse')}   ? unmeasured: ${count('unmeasured')}   (unmarked: within noise)`,
    ...(quiet ? [] : ['The computer was busy during one of the two: measure both again, one after the other.']),
  ].join('\n');
  return { verdicts, text };
};

module.exports = { BUSY_LOAD, compare, judge, median, table };
