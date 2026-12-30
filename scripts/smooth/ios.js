/**
 * Plays a flow on an iOS Simulator and records what the app's processor time
 * went on. Used by measure.js when --device is a Simulator's UDID.
 *
 * Written and used on one repo's Mac (2026-12-23). Since then the app's name, its
 * sign-in screen and its install command come from the config, and the builds can be
 * played in turns: that has not been run on a Mac yet.
 *
 * Instruments does not count late frames on a Simulator («Hitches is not
 * supported on this platform»), so nothing here says how a scroll looks. What
 * it does say: how long the main and the JavaScript thread worked in each step,
 * the longest either went without a rest (a tap waits behind that), and memory.
 *
 * Taps go through Maestro's own on-device driver, spoken to directly: a Maestro
 * flow reads the whole screen before and after each command, and that reading
 * runs on the app's main thread, inside what is being measured.
 */
const { execFileSync, spawn, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { repoRoot } = require('./config.js');

/** Not Maestro's 22087, which any other session's flow would be using. */
const DRIVER_PORT = 22187;
const DRIVER_JAR = path.join(os.homedir(), '.maestro/lib/maestro-ios-driver.jar');

/** Samples arrive every millisecond; a hole longer than this is the thread resting. */
const REST_NS = 4e6;

const sleep = (seconds) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, seconds * 1000);
const isSimulator = (device) => /^[0-9A-F]{8}(-[0-9A-F]{4}){3}-[0-9A-F]{12}$/i.test(device ?? '');

const hasTestId = (testId) => ({ identifier }) => identifier === testId;

/** Centre of the first element on screen that `is` the one, in a driver hierarchy, or null. */
const centreIn = (element, is, screen) => {
  const { X, Y, Width, Height } = element.frame ?? {};
  const centre = [X + Width / 2, Y + Height / 2];
  const shown = Width > 0 && Height > 0 && centre[0] > 0 && centre[0] < screen.width && centre[1] > 0 && centre[1] < screen.height;
  if (is(element) && shown) return centre;
  for (const child of element.children ?? []) {
    const found = centreIn(child, is, screen);
    if (found) return found;
  }
  return null;
};

// ── The device ──────────────────────────────────────────────────────────────

const simctl = (...args) => execFileSync('xcrun', ['simctl', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

/** Where each pass of a `scroll` starts and ends, as parts of the height: down, or up when negative (a chat is read upwards). */
const scrollTravel = (times) => ({ from: times > 0 ? 0.75 : 0.3, to: times > 0 ? 0.3 : 0.75, times: Math.abs(times) });

/** Android's back button, which an iPhone does not have: there it is the app's own, by its testID or by what VoiceOver reads. */
const BACK = 'KEYCODE_BACK';
const isBack = (names) => ({ identifier, label }) => [names].flat().some((name) => name === identifier || name === label);

/**
 * iOS asks «Open in …?» the first time a link opens an app, and nobody is there to answer.
 * This is where it keeps the answer: who opens the link, the link's scheme, and the app allowed.
 */
const linkApproval = (link, pkg) => [
  'defaults', 'write', 'com.apple.launchservices.schemeapproval',
  `com.apple.CoreSimulator.CoreSimulatorBridge-->${link.split(':')[0]}`, '-string', pkg,
];

/**
 * The driver, unpacked anew each time it starts. Every day macOS deletes from the temp folder what is
 * older than three days, and these files keep the dates of their build: a copy from before is found half gone.
 */
const unpackDriver = (jar, workDir) => {
  const products = path.join(workDir, 'driver-iPhoneSimulator');
  fs.rmSync(products, { recursive: true, force: true });
  execFileSync('unzip', ['-qo', jar, 'driver-iPhoneSimulator/*', '-d', workDir]);
  const built = path.join(products, 'Debug-iphonesimulator');
  fs.readdirSync(built).filter((name) => name.endsWith('.zip')).forEach((name) => execFileSync('unzip', ['-qo', name], { cwd: built }));
  return products;
};

const createDriver = (udid, pkg, workDir, back) => {
  const call = (endpoint, body) => {
    const post = body ? ['-X', 'POST', '-H', 'Content-Type: application/json', '-d', JSON.stringify(body)] : [];
    return execFileSync('curl', ['-sS', '--fail', '-m', '30', ...post, `http://127.0.0.1:${DRIVER_PORT}/${endpoint}`], {
      encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'pipe'],
    });
  };
  const answers = () => {
    try {
      call('status');
      return true;
    } catch {
      return false;
    }
  };
  let child = null;

  const start = () => {
    if (answers()) throw new Error(`Port ${DRIVER_PORT} is taken: another measurement is running on this computer`);
    const products = unpackDriver(DRIVER_JAR, workDir);
    child = spawn('xcodebuild', [
      'test-without-building', '-xctestrun', path.join(products, 'maestro-driver-ios-config.xctestrun'), '-destination', `id=${udid}`,
    ], { stdio: 'ignore', env: { ...process.env, TEST_RUNNER_PORT: String(DRIVER_PORT) } });
    const until = Date.now() + 60e3;
    while (!answers()) {
      if (Date.now() > until) throw new Error('The on-device driver did not start');
      sleep(1);
    }
  };
  const stop = () => {
    child?.kill('SIGINT');
    child = null;
    for (let i = 0; i < 20 && answers(); i += 1) sleep(0.5);
  };

  const screen = () => JSON.parse(call('viewHierarchy', { appIds: [pkg], excludeKeyboardElements: true })).axElement;
  const sizeOf = (element) => {
    if (element.frame?.Width > 0) return { width: element.frame.Width, height: element.frame.Height };
    return (element.children ?? []).map(sizeOf).find(Boolean) ?? null;
  };
  /** Which of these testIDs shows first. */
  const findAny = (testIds, timeout) => {
    const until = Date.now() + timeout * 1000;
    do {
      const tree = screen();
      const size = sizeOf(tree);
      const shown = size && testIds.find((testId) => centreIn(tree, hasTestId(testId), size));
      if (shown) return { testId: shown, centre: centreIn(tree, hasTestId(shown), size), size };
      sleep(1);
    } while (Date.now() < until);
    throw new Error(`None of ${testIds.join(', ')} appeared on ${udid}`);
  };
  /** What the step will do, found BEFORE its clock starts: looking for a testID stalls the app. */
  const prepare = (action) => {
    if (action.tap) {
      const [x, y] = findAny([action.tap], 30).centre;
      return () => call('touch', { x, y });
    }
    if (action.scroll) {
      const { width, height } = sizeOf(screen());
      const { from, to, times } = scrollTravel(action.scroll);
      const [x, startY, endY] = [width / 2, height * from, height * to];
      return () => {
        for (let i = 0; i < times; i += 1) call('swipe', { startX: x, startY, endX: x, endY, duration: 0.1 });
      };
    }
    if (action.swipe) {
      const { size, centre } = findAny([action.swipe.on], 30);
      const [startX, endX] = [size.width * 0.85, size.width * 0.15];
      return () => {
        for (let i = 0; i < action.swipe.times; i += 1) call('swipe', { startX, startY: centre[1], endX, endY: centre[1], duration: 0.1 });
      };
    }
    if (action.link) {
      simctl('spawn', udid, ...linkApproval(action.link, pkg));
      return () => simctl('openurl', udid, action.link);
    }
    if (action.key === BACK) {
      if (!back) throw new Error('This repo has no `ios.back` in .agents/smooth.config.json: say there the testID or the accessibility label of the app\'s back button');
      const tree = screen();
      const centre = centreIn(tree, isBack(back), sizeOf(tree));
      if (!centre) throw new Error(`No button called ${[back].flat().join(' or ')} to go back with on ${udid}`);
      return () => call('touch', { x: centre[0], y: centre[1] });
    }
    throw new Error(`A Simulator cannot play ${JSON.stringify(action)} yet`);
  };
  return { start, stop, findAny, prepare };
};

// ── One play ────────────────────────────────────────────────────────────────

const launch = (udid, pkg) => {
  try {
    simctl('terminate', udid, pkg);
  } catch {
    // It was not running.
  }
  return Number(simctl('launch', udid, pkg).trim().split(' ').pop());
};

const footprintMb = (pid) => {
  const [, amount, unit] = execFileSync('footprint', ['-p', String(pid)], { encoding: 'utf8' }).match(/Footprint: ([\d.]+) (KB|MB|GB)/);
  return Math.round(Number(amount) * { KB: 1 / 1024, MB: 1, GB: 1024 }[unit]);
};

/** The raw recordings among the files `lsof -Fn` lists. */
const rawRecordings = (listed) => listed.split('\n').filter((line) => /^n\/.*\/instruments[^/]*\.ktrace$/.test(line)).map((line) => line.slice(1));

/** The files a recorder has open: a helper it starts is what writes. `lsof` and `pgrep` answer 1 when they find nothing. */
const openFilesOf = (pid) => {
  const said = (program, args) => spawnSync(program, args, { encoding: 'utf8' }).stdout ?? '';
  const helpers = said('pgrep', ['-P', String(pid)]).split('\n').filter(Boolean);
  return said('lsof', ['-p', [pid, ...helpers].join(','), '-Fn']);
};

const record = (udid, pid, trace) => {
  const started = `smooth.${process.pid}.${Date.now()}`;
  const waiting = spawn('notifyutil', ['-1', started], { stdio: 'ignore' });
  const recorder = spawn('xcrun', [
    'xctrace', 'record', '--template', 'Time Profiler', '--device', udid, '--attach', String(pid),
    '--output', trace, '--no-prompt', '--notify-tracing-started', started,
  ], { stdio: 'ignore' });
  const ended = (child) => new Promise((resolve) => { child.once('exit', resolve); });
  const recorderEnded = ended(recorder);
  return {
    started: Promise.race([ended(waiting), recorderEnded.then(() => { throw new Error('Instruments stopped before recording'); })]),
    stop: async () => {
      waiting.kill();
      // Instruments leaves the raw recording in the temp folder once it is in the trace: 100 to 350 MB a play.
      const raw = rawRecordings(openFilesOf(recorder.pid));
      recorder.kill('SIGINT');
      await recorderEnded;
      raw.forEach((file) => fs.rmSync(file, { force: true }));
    },
  };
};

/** Plays while it records. A step that fails stops the recorder too: left running, it keeps this program, and its turn, for ever. */
const whileRecording = async (recording, play) => {
  try {
    await recording.started;
    return play();
  } finally {
    await recording.stop();
  }
};

const playOnce = async ({ driver, udid, pkg }, flow, out) => {
  fs.mkdirSync(out, { recursive: true });
  const pid = launch(udid, pkg);
  flow.open.forEach((step) => driver.findAny([step.waitFor], 60));
  sleep(3);
  const trace = path.join(out, 'play.trace');
  fs.rmSync(trace, { recursive: true, force: true });
  const steps = await whileRecording(record(udid, pid, trace), () => {
    sleep(1);
    return flow.steps.map((step) => {
      const act = driver.prepare(step.do);
      sleep(1);
      const start = Date.now();
      act();
      sleep(step.seconds);
      const end = Date.now();
      simctl('io', udid, 'screenshot', path.join(out, `${step.name}.png`));
      return { name: step.name, start, end, memoryMb: footprintMb(pid) };
    });
  });
  fs.writeFileSync(path.join(out, 'steps.json'), JSON.stringify(steps, null, 1));
  return { trace, steps };
};

// ── Reading the recording ───────────────────────────────────────────────────

/**
 * The samples of an exported time profile. Instruments writes a value once,
 * with an id, and points at it afterwards.
 */
const parseSamples = (xml) => {
  const times = new Map();
  const threads = new Map();
  const weights = new Map();
  const frames = new Map();
  const stacks = new Map();
  const samples = [];
  for (const [row] of xml.matchAll(/<row>[\s\S]*?<\/row>/g)) {
    for (const [, id, ns] of row.matchAll(/<sample-time id="(\d+)"[^>]*>(\d+)</g)) times.set(id, Number(ns));
    for (const [, id, name] of row.matchAll(/<thread id="(\d+)" fmt="([^"]*)"/g)) threads.set(id, name);
    for (const [, id, ns] of row.matchAll(/<weight id="(\d+)"[^>]*>(\d+)</g)) weights.set(id, Number(ns));
    for (const [, id, name] of row.matchAll(/<frame id="(\d+)" name="([^"]*)"/g)) frames.set(id, name);
    // Two threads sampled at the same instant share one.
    const time = times.get(row.match(/<sample-time (?:id|ref)="(\d+)"/)[1]);
    const thread = threads.get(row.match(/<thread (?:id|ref)="(\d+)"/)[1]);
    const weight = weights.get(row.match(/<weight (?:id|ref)="(\d+)"/)[1]);
    const stackId = row.match(/<(?:tagged-)?backtrace id="(\d+)"/)?.[1];
    if (stackId) stacks.set(stackId, [...row.matchAll(/<frame (?:id|ref)="(\d+)"/g)].map(([, id]) => frames.get(id) ?? '(no name)'));
    const stack = stacks.get(stackId ?? row.match(/<(?:tagged-)?backtrace ref="(\d+)"/)?.[1]) ?? [];
    samples.push({ time, thread, weight, stack });
  }
  return samples.sort((a, b) => a.time - b.time);
};

const threadKind = (name) => {
  if (/^Main Thread/.test(name)) return 'main';
  return /JavaScript/.test(name) ? 'js' : 'other';
};

const busyMs = (samples) => Math.round(samples.reduce((sum, { weight }) => sum + weight, 0) / 1e6);

/** The longest a thread worked without a rest. */
const longestMs = (samples) => {
  let longest = 0;
  let from = null;
  samples.forEach(({ time, weight }, i) => {
    if (i === 0 || time - samples[i - 1].time > REST_NS) from = time;
    longest = Math.max(longest, time + weight - from);
  });
  return Math.round(longest / 1e6);
};

const judgeSteps = (samples, steps, traceStart) => {
  const kinds = new Set(samples.map(({ thread }) => threadKind(thread)));
  if (!kinds.has('main') || !kinds.has('js')) throw new Error('No main or JavaScript thread in the recording, nothing to judge');
  return steps.map(({ start, end, ...step }) => {
    const during = samples.filter(({ time }) => time >= (start - traceStart) * 1e6 && time < (end - traceStart) * 1e6);
    const on = (kind) => during.filter(({ thread }) => threadKind(thread) === kind);
    return {
      ...step,
      mainMs: busyMs(on('main')),
      mainStuckMs: longestMs(on('main')),
      jsMs: busyMs(on('js')),
      jsStuckMs: longestMs(on('js')),
    };
  });
};

const readTrace = (trace) => {
  const exported = (...args) =>
    execFileSync('xcrun', ['xctrace', 'export', '--input', trace, ...args], { encoding: 'utf8', maxBuffer: 1 << 30, stdio: ['ignore', 'pipe', 'ignore'] });
  const traceStart = Date.parse(exported('--toc').match(/<start-date>([^<]+)</)[1]);
  return { traceStart, samples: parseSamples(exported('--xpath', '/trace-toc/run/data/table[@schema="time-profile"]')) };
};

const analyse = ({ trace, steps }) => {
  const { traceStart, samples } = readTrace(trace);
  return judgeSteps(samples, steps, traceStart);
};

/** What each thread did in one step, by the functions it was inside, longest first. */
const why = (dir, stepName) => {
  const step = JSON.parse(fs.readFileSync(path.join(dir, 'steps.json'), 'utf8')).find(({ name }) => name === stepName);
  if (!step) throw new Error(`No step "${stepName}" in ${dir}`);
  const { traceStart, samples } = readTrace(path.join(dir, 'play.trace'));
  const during = samples.filter(({ time }) => time >= (step.start - traceStart) * 1e6 && time < (step.end - traceStart) * 1e6);
  return ['main', 'js', 'other'].map((kind) => {
    const own = during.filter(({ thread }) => threadKind(thread) === kind);
    const inside = new Map();
    own.forEach(({ stack, weight }) => new Set(stack).forEach((name) => inside.set(name, (inside.get(name) ?? 0) + weight)));
    const top = [...inside].filter(([name]) => !/^0x/.test(name)).sort((a, b) => b[1] - a[1]).slice(0, 45);
    return [`== ${kind}: ${busyMs(own)} ms of processor`, ...top.map(([name, ns]) => `  ${String(Math.round(ns / 1e6)).padStart(6)} ms  ${name.slice(0, 150)}`)].join('\n');
  }).join('\n');
};

// ── What measure.js calls ───────────────────────────────────────────────────

/** The repo's own way of putting the app on a Simulator with one checkout's JavaScript in it: `ios.install` in the config. */
const installWith = ({ ios }, { app, udid, js }, exec = execFileSync) => {
  if (!ios?.install) throw new Error('This repo has no `ios.install` in .agents/smooth.config.json: say there what installs the app on a Simulator (README.md, «Smoothness passes»)');
  exec('sh', ['-c', ios.install], {
    cwd: repoRoot(), stdio: ['ignore', 'ignore', 'inherit'],
    env: { ...process.env, SMOOTH_APP: path.resolve(app), SMOOTH_UDID: udid, SMOOTH_JS: path.resolve(js) },
  });
};

/**
 * A Simulator that plays the JavaScript it is handed: `use` installs the app with it, and signs in if
 * nobody is. The app is `ios.package` where its name differs from Android's.
 */
const prepareSimulator = ({ udid, app, out, config, flow, maestroLogin }, tools = { createDriver, installWith, launch }) => {
  const pkg = config.ios?.package ?? config.package;
  const signedOut = config.login?.signedOut;
  const work = path.join(os.tmpdir(), `smooth-driver-${os.userInfo().uid}`);
  fs.mkdirSync(work, { recursive: true });
  fs.mkdirSync(out, { recursive: true });
  const driver = tools.createDriver(udid, pkg, work, config.ios?.back);
  let installed = null;
  let running = false;
  const stop = () => {
    driver.stop();
    running = false;
  };
  const use = (js, again = false) => {
    if (!again && installed === js) return;
    // The driver holds the app it was started with.
    if (running) stop();
    tools.installWith(config, { app, udid, js });
    installed = js;
    driver.start();
    running = true;
    try {
      tools.launch(udid, pkg);
      // An app with no sign-in, or one that also opens for guests, has no such screen: it is played as it opens.
      if (signedOut && driver.findAny([signedOut, flow.open[0].waitFor], 60).testId === signedOut) {
        // Two drivers cannot share a Simulator.
        stop();
        maestroLogin(pkg);
        driver.start();
        running = true;
      }
    } catch (error) {
      stop();
      // Not ready to play: the next `use` of this same JavaScript starts over.
      installed = null;
      throw error;
    }
  };
  return { use, play: (dir) => playOnce({ driver, udid, pkg }, flow, dir), stop };
};

module.exports = { analyse, centreIn, createDriver, hasTestId, installWith, isBack, isSimulator, judgeSteps, linkApproval, longestMs, parseSamples, prepareSimulator, rawRecordings, record, scrollTravel, unpackDriver, whileRecording, why };
