// What scripts/smooth/analyze.py reads out of a recording. Perfetto answers SQL
// over a trace, so here SQLite answers the same SQL over a few rows: no download
// and no saved trace, but the real queries.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';

const DIR = path.join(import.meta.dirname, '../smooth');
const DRIVER = `
import json, runpy, sqlite3, sys, types
db = sqlite3.connect(':memory:')
db.executescript('''
  create table process (upid, pid, name);
  create table thread (utid, upid, tid, name);
  create table thread_track (id, utid);
  create table slice (ts, dur, name, depth, track_id);
  create table sched (utid, ts, dur);
''')
for table, rows in json.loads(sys.argv[2]).items():
    for row in rows:
        db.execute(f"insert into {table} values ({','.join('?' * len(row))})", row)

class TraceProcessor:
    def __init__(self, trace): pass
    def query(self, sql):
        found = db.execute(sql)
        names = [column[0] for column in found.description]
        return [types.SimpleNamespace(**dict(zip(names, row))) for row in found]

sys.modules['perfetto'] = types.ModuleType('perfetto')
sys.modules['perfetto.trace_processor'] = types.SimpleNamespace(TraceProcessor=TraceProcessor)
sys.argv = json.loads(sys.argv[1])
runpy.run_path(sys.argv[0], run_name='__main__')
`;

const ms = (n) => n * 1e6;
const second = (n) => n * 1e9;
/** Our app is pid 42, and it kept the name it was born with; another app is as busy beside it. */
const recording = () => ({
  process: [[1, 42, 'zygote64'], [2, 77, 'com.example.app']],
  thread: [[10, 1, 42, 'main'], [11, 1, 43, 'RenderThread'], [12, 1, 44, 'mqt_v_js'], [20, 2, 77, 'main'], [21, 2, 78, 'RenderThread'], [22, 2, 79, 'mqt_v_js']],
  thread_track: [[110, 10], [111, 11], [120, 20]],
  slice: [
    [second(1.1), ms(116.7), 'Choreographer#doFrame 1', 0, 110],
    [second(1.11), ms(90), 'layout', 1, 110],
    [second(1.5), ms(10), 'DrawFrame 1', 0, 111],
    [second(1.2), ms(900), 'Choreographer#doFrame 9', 0, 120],
  ],
  sched: [[10, second(1.1), ms(40)], [12, second(1.9), ms(200)], [22, second(1), ms(999)]],
});
const steps = [{ name: 'open', pid: 42, start: 1, end: 2, views: 9 }];

const analyze = (rows, input, ...args) =>
  spawnSync('python3', ['-I', '-c', DRIVER, JSON.stringify([path.join(DIR, 'analyze.py'), ...args]), JSON.stringify(rows)], {
    input: JSON.stringify(input), encoding: 'utf8',
  });

test('only the app is judged, found by its pid, and only inside the step', () => {
  const { stdout, stderr } = analyze(recording(), steps, 'trace');
  assert.deepEqual(JSON.parse(stdout || `"${stderr}"`), [{ name: 'open', views: 9, waitMs: null, lateFrames: 1, worstMs: 117, frozenMs: 100, screenWaitMs: 0, jsMs: 100 }]);
});

test('a step where the app did nothing is an error that names it, never zeros', () => {
  const { status, stdout, stderr } = analyze(recording(), [...steps, { name: 'gone', pid: 42, start: 5, end: 6 }], 'trace');
  assert.notEqual(status, 0);
  assert.equal(stdout, '');
  assert.match(stderr, /gone: the app did nothing/);
});

test('JavaScript with no frame is a step that happened', () => {
  const rows = recording();
  rows.sched.push([12, second(5.1), ms(30)]);
  const { stdout } = analyze(rows, [...steps, { name: 'quiet', pid: 42, start: 5, end: 6 }], 'trace');
  assert.deepEqual(JSON.parse(stdout)[1], { name: 'quiet', waitMs: null, lateFrames: 0, worstMs: 0, frozenMs: 0, screenWaitMs: 0, jsMs: 30 });
});

test('a frame that only waited for the screen is not late, and one that worked too long is, by its own work', () => {
  const rows = recording();
  rows.slice = [
    [second(1.1), ms(60), 'DrawFrame 1', 0, 111], [second(1.1), ms(50), 'dequeueBuffer', 1, 111],
    [second(1.1), ms(58), 'Choreographer#doFrame 1', 0, 110], [second(1.1), ms(55), 'postAndWait', 1, 110],
    [second(1.4), ms(90), 'DrawFrame 2', 0, 111], [second(1.4), ms(30), 'dequeueBuffer', 1, 111],
  ];
  const [open] = JSON.parse(analyze(rows, steps, 'trace').stdout);
  assert.deepEqual([open.lateFrames, open.worstMs, open.frozenMs, open.screenWaitMs], [1, 60, 43, 135]);
});

test('the wait ends with the first frame begun after the content was ready, once it is drawn', () => {
  const rows = recording();
  rows.slice.push(
    [second(1.19), ms(4), 'DrawFrame 0', 0, 111],
    [second(1.3), ms(20), 'Choreographer#doFrame 2', 0, 110], [second(1.31), ms(30), 'DrawFrame 2', 0, 111],
  );
  const waitOf = (readyAt) => JSON.parse(analyze(rows, [{ ...steps[0], readyAt }], 'trace').stdout)[0].waitMs;
  assert.equal(waitOf(1.15), 340, 'the frame under way at 1.15 cannot hold it');
  assert.equal(waitOf(1.9), null, 'no frame came after');
  assert.equal(waitOf(null), null);
});

test('a pid the trace does not know is an error', () => {
  const { status, stderr } = analyze(recording(), [{ ...steps[0], pid: 99 }], 'trace');
  assert.notEqual(status, 0);
  assert.match(stderr, /app processes 99: main, render or JS thread missing/);
});

test('why takes the longest frame of the step apart: working, waiting and what it held', () => {
  const { stdout, stderr } = analyze(recording(), steps, 'why', 'trace', 'open');
  assert.match(stdout, /longest main-thread frame: 117 ms at 1\.10, 40 working and 77 waiting/, stderr);
  assert.match(stdout, /d1 +90 ms +layout/);
  assert.match(stdout, /half second[^\n]*\n +0 100\n/);
  assert.doesNotMatch(stdout, /900 ms/, 'the other app stays out');
});
