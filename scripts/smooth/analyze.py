"""How smooth each step of a recorded flow was. Called by measure.js.

analyze.py <trace> < steps.json   (steps: name, pid of the app at its end, start and end in device uptime seconds)
analyze.py why <trace> <step> < steps.json   what the app's threads did in between, longest first,
    then the longest frame taken apart and when the JavaScript was busy

Per step: lateFrames, frames that took over a 60 Hz slot on the main or the render
thread; worstMs, the longest one; frozenMs, all the time past the slot added up;
jsMs, processor time of the JavaScript thread, which freezes nothing by itself but
is what a tap waits behind.
"""
import json
import sys

from perfetto.trace_processor import TraceProcessor

SLOT_NS = 16.7e6
HALF_SECOND = 500_000_000


def app_threads(tp, steps):
    # By pid, never by name: a process born while recording can stay «zygote64» in the trace.
    pids = ','.join(str(pid) for pid in sorted({step['pid'] for step in steps}))
    rows = list(tp.query(f"""
        select t.utid, t.name, t.tid = p.pid as is_main from thread t join process p using (upid)
        where p.pid in ({pids})"""))
    main = [r.utid for r in rows if r.is_main]
    render = [r.utid for r in rows if r.name == 'RenderThread']
    js = [r.utid for r in rows if r.name and r.name.startswith('mqt_v_js')]
    if not (main and render and js):
        raise SystemExit(f'app processes {pids}: main, render or JS thread missing from the trace, nothing to judge')
    return main, render, js


def slices(tp, utids, like):
    ids = ','.join(map(str, utids))
    return [(r.ts, r.dur) for r in tp.query(f"""
        select s.ts, s.dur from slice s join thread_track tt on s.track_id = tt.id
        where tt.utid in ({ids}) and s.name like '{like}' and s.dur > 0""")]


def running_ms(tp, utids, start, end):
    ids = ','.join(map(str, utids))
    row = next(iter(tp.query(f"""
        select coalesce(sum(min(ts + dur, {end}) - max(ts, {start})), 0) ns from sched
        where utid in ({ids}) and ts < {end} and ts + dur > {start} and dur > 0""")))
    return row.ns / 1e6


def judge(tp, steps):
    main, render, js = app_threads(tp, steps)
    frames = slices(tp, main, 'Choreographer#doFrame%') + slices(tp, render, 'DrawFrame%')
    if not frames:
        raise SystemExit('No frames in the trace: was the screen on?')
    out = []
    for step in steps:
        step = {key: value for key, value in step.items() if key != 'pid'}
        start, end = int(step.pop('start') * 1e9), int(step.pop('end') * 1e9)
        drawn = [dur for ts, dur in frames if start <= ts < end]
        if not drawn and not running_ms(tp, js, start, end):
            raise SystemExit(f"{step['name']}: the app did nothing at all, so it was not recorded; zeros would read as smooth. "
                             'If it is idle by design there is nothing to measure: take the step out of the flow')
        late = [dur for dur in drawn if dur > SLOT_NS]
        out.append({
            **step,
            'lateFrames': len(late),
            'worstMs': round(max(late, default=0) / 1e6),
            'frozenMs': round(sum(dur - SLOT_NS for dur in late) / 1e6),
            'jsMs': round(running_ms(tp, js, start, end)),
        })
    return out


def why(tp, steps, name):
    main, render, js = app_threads(tp, steps)
    step = next(step for step in steps if step['name'] == name)
    start, end = int(step['start'] * 1e9), int(step['end'] * 1e9)
    for label, utids in (('main', main), ('render', render), ('js', js)):
        ids = ','.join(map(str, utids))
        print(f'== {label}: {running_ms(tp, utids, start, end):.0f} ms of processor')
        for r in tp.query(f"""
            select s.depth, substr(s.name, 1, 90) n, count(*) c, sum(s.dur) / 1e6 ms, max(s.dur) / 1e6 worst
            from slice s join thread_track tt on s.track_id = tt.id
            where tt.utid in ({ids}) and s.ts between {start} and {end} and s.depth <= 4
            group by 1, 2 order by ms desc limit 18"""):
            print(f'  d{r.depth} {r.ms:7.0f} ms  x{r.c:<5} worst {r.worst:5.0f}  {r.n}')
    longest_frame(tp, main, start, end)
    print('== js, processor ms in each half second (it names no work: match it to what the screen did)')
    print('  ' + ' '.join(f'{running_ms(tp, js, at, min(at + HALF_SECOND, end)):.0f}' for at in range(start, end, HALF_SECOND)))


def longest_frame(tp, main, start, end):
    ids = ','.join(map(str, main))
    frame = next(iter(tp.query(f"""
        select s.ts, s.dur, tt.utid from slice s join thread_track tt on s.track_id = tt.id
        where tt.utid in ({ids}) and s.name like 'Choreographer#doFrame%' and s.ts between {start} and {end}
        order by s.dur desc limit 1""")), None)
    if frame is None:
        return
    until = frame.ts + frame.dur
    worked = running_ms(tp, [frame.utid], frame.ts, until)
    print(f'== longest main-thread frame: {frame.dur / 1e6:.0f} ms at {frame.ts / 1e9:.2f}, '
          f'{worked:.0f} working and {frame.dur / 1e6 - worked:.0f} waiting')
    for r in tp.query(f"""
        select s.depth, substr(s.name, 1, 90) n, s.dur / 1e6 ms from slice s join thread_track tt on s.track_id = tt.id
        where tt.utid = {frame.utid} and s.ts between {frame.ts} and {until} and s.dur > 1e6
        order by s.dur desc limit 15"""):
        print(f'  d{r.depth} {r.ms:7.0f} ms  {r.n}')


if __name__ == '__main__':
    if sys.argv[1] == 'why':
        why(TraceProcessor(trace=sys.argv[2]), json.load(sys.stdin), sys.argv[3])
    else:
        print(json.dumps(judge(TraceProcessor(trace=sys.argv[1]), json.load(sys.stdin))))
