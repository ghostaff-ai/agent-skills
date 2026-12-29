#!/usr/bin/env node
/**
 * Plays one flow of the repo's smooth config on an Android device or an iOS
 * Simulator and records how smooth each step was.
 *
 *   node scripts/smooth/measure.js run home --device emulator-5574 --before before.apk --after after.apk --out DIR
 *   node scripts/smooth/measure.js run home --device emulator-5574 --apk before.apk --out DIR/before
 *   node scripts/smooth/measure.js run home --device <UDID> --app DIR --js DIR --out DIR/before      (a Simulator)
 *   node scripts/smooth/measure.js noise home --device emulator-5574 --apk before.apk --out DIR/noise
 *   node scripts/smooth/measure.js compare DIR/before DIR/after [--noise DIR/noise] [--runs 3]
 *   node scripts/smooth/measure.js why DIR/before/fast-1 <step>      (what the time went on)
 *   node scripts/smooth/measure.js film home --device emulator-5574 --apk after.apk --out DIR/film [--step <step>]
 *   node scripts/smooth/measure.js check                             (is the config playable?)
 *
 * `run` installs the build, signs in, then plays the flow RUNS times from a fresh
 * start of the app at each speed, with a system trace (Perfetto) of each: «fast» is
 * this computer's, «slow» an old phone's (slow.js; not on a Simulator). With
 * --before and --after it plays the two builds in turns (before, after, before,
 * after…) and leaves DIR/before and DIR/after: what changes on the computer
 * meanwhile then falls on both. Each holds result.json, the traces and a
 * screenshot of every step's end.
 *
 * `noise` is the same with one build on both sides: what differs there, this
 * computer made up. `compare` reads DIR/noise beside the two when it is there.
 *
 * With `network` in the config the app reaches its test server through network.js, which
 * counts each step's requests and bytes, and a third speed, «network», plays the flow
 * with every answer late and no faster than a poor connection.
 *
 * `--runs 1` is a quick look; `--speeds fast`, `slow` or `network` plays one of them; `compare`
 * wants five. `run`, `noise` and `film` wait for their turn on this computer
 * (turn.js), so other agents' work never runs under them.
 *
 * Only a production-style build tells the truth: a dev client runs unoptimised
 * JavaScript, and `run` refuses one. Numbers compare on ONE device in one
 * sitting, never between two people's machines.
 */
const { execFile, execFileSync, spawnSync } = require('child_process');
const { createHash } = require('crypto');
const { promisify } = require('util');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { BUSY_LOAD, MIN_RUNS, compare, noiseOf, table } = require('./compare.js');
const { loadConfig, repoRoot } = require('./config.js');
const { film } = require('./film.js');
const ios = require('./ios.js');
const { countsOf, slowOf, startProxy } = require('./network.js');
const { readSpeeds, slowDown } = require('./slow.js');
const { takeTurn } = require('./turn.js');

const RUNS = MIN_RUNS;
const MAESTRO = process.env.MAESTRO || path.join(os.homedir(), '.maestro/bin/maestro');
const REMOTE_TRACE = '/data/misc/perfetto-traces/smooth.pftrace';
/** Who this tool last signed in on the device. */
const SIGNED_IN = '/data/local/tmp/smooth-signed-in';
const ANIMATION_SCALES = ['animator_duration_scale', 'transition_animation_scale', 'window_animation_scale'];
const NOISE = 'noise.json';
/** What a step's row is called at each speed. */
const ROW = { fast: '', slow: ' (slow)', network: ' (slow network)' };

const sleep = (seconds) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, seconds * 1000);

/** How much work waits per core: 1 is a full computer. */
const loadPerCore = () => Number((os.loadavg()[0] / os.cpus().length).toFixed(2));

const parseArgs = (argv) => {
  const options = {};
  const rest = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i].startsWith('--')) options[argv[i].slice(2)] = argv[(i += 1)];
    else rest.push(argv[i]);
  }
  return { rest, options };
};

/** Two repos' apps can share a device, and one app two servers: the mark names the app, where it signs in and the person. */
const markOf = (pkg, env, as) => createHash('sha1').update(JSON.stringify([pkg, env, as])).digest('hex');

const isEmulator = (serial) => serial.startsWith('emulator-');

/** Centre of the first node with this attribute in a uiautomator dump, or null. */
const centreWith = (xml, attribute) => {
  const node = xml.match(/<node [^>]*>/g)?.find((candidate) => candidate.includes(attribute));
  const bounds = node?.match(/bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/)?.slice(1).map(Number);
  return bounds ? [(bounds[0] + bounds[2]) / 2, (bounds[1] + bounds[3]) / 2] : null;
};
const centreOf = (xml, testId) => centreWith(xml, `resource-id="${testId}"`);

/** Close the app and open it from nothing, as a tap on its icon does. */
const launchCommand = (pkg) => `am force-stop ${pkg}; monkey -p ${pkg} -c android.intent.category.LAUNCHER 1 >/dev/null 2>&1`;

const createDevice = (serial, pkg, exec = execFileSync) => {
  const adb = (args, options = {}) =>
    exec('adb', ['-s', serial, ...args], { encoding: 'utf8', maxBuffer: 1 << 28, ...options });
  const shell = (command) => adb(['shell', command]);
  let neverRests = false;
  const screen = () => {
    // Without the rm, a dump that fails hands back the last screen's.
    const said = shell('rm -f /sdcard/smooth.xml; uiautomator dump /sdcard/smooth.xml 2>&1; true');
    neverRests = said.includes('could not get idle state');
    return neverRests ? '' : shell('cat /sdcard/smooth.xml 2>/dev/null; true');
  };
  /** Why the app may not have got there: a thread at 100% is a hang, not a slow screen. */
  const whatItWasDoing = () => {
    // The second look: the first counts from when the app was opened.
    const looks = shell(`top -H -b -q -n 2 -d 1 -s 1 -o %CPU,CMD -p $(pidof ${pkg}) 2>/dev/null; true`).trim().split(/\n\s*\n/);
    const threads = looks.at(-1).split('\n').slice(0, 5).join('\n');
    return [
      ...(neverRests ? ['Something on this screen never stops moving (look for an animation that repeats forever), so Android cannot read it. If it has to, say "neverRests": true in the flow.'] : []),
      threads ? `The app's busiest threads, % of a core:\n${threads}` : `${pkg} is not running.`,
    ].join('\n');
  };
  /** Where each step's testID was the last time the screen could be read. */
  const seen = new Map();
  /** Which of these testIDs shows first. */
  const findAny = (testIds, timeout) => {
    const until = Date.now() + timeout * 1000;
    do {
      const xml = screen();
      const shown = testIds.find((testId) => centreOf(xml, testId));
      if (shown) return shown;
      sleep(1);
    } while (Date.now() < until);
    throw new Error(`None of ${testIds.join(', ')} appeared on ${serial}. ${whatItWasDoing()}`);
  };
  const find = (testId, step, timeout = 30) => {
    const place = `${step}/${testId}`;
    if (seen.has(place) && !screen() && neverRests) return seen.get(place);
    findAny([testId], timeout);
    // Read again: the first sight of it may be mid-transition.
    const centre = centreOf(screen(), testId) ?? centreOf(screen(), testId);
    seen.set(place, centre);
    return centre;
  };
  const [width, height] = shell('wm size').match(/(\d+)x(\d+)\s*$/).slice(1).map(Number);

  /** What the step will do, found BEFORE its clock starts: looking for a testID stalls the app. */
  const prepare = (action, step, timeout) => {
    if (action.tap) {
      const [x, y] = find(action.tap, step, timeout);
      return `input tap ${x} ${y}`;
    }
    if (action.link) return `am start -a android.intent.action.VIEW -d '${action.link}' ${pkg} >/dev/null`;
    if (action.launch) return launchCommand(pkg);
    if (action.key) return `input keyevent ${action.key}`;
    if (action.scroll) {
      const { from, to, times } = ios.scrollTravel(action.scroll);
      const swipe = `input swipe ${width / 2} ${Math.round(height * from)} ${width / 2} ${Math.round(height * to)} 150`;
      return Array(times).fill(swipe).join('; sleep 0.4; ');
    }
    if (action.swipe) {
      const [, y] = find(action.swipe.on, step, timeout);
      const swipe = `input swipe ${Math.round(width * 0.85)} ${y} ${Math.round(width * 0.15)} ${y} 150`;
      return Array(action.swipe.times).fill(swipe).join('; sleep 0.4; ');
    }
    throw new Error(`Unknown action ${JSON.stringify(action)}`);
  };
  /** Google's «Location Accuracy» sheet, which covers the app on a device never used before. True when it was up. */
  const acceptLocationPrompt = () => {
    const button = centreWith(screen(), 'text="Turn on"');
    if (button) shell(`input tap ${button.join(' ')}`);
    return button !== null;
  };
  return { serial, adb, shell, find, findAny, prepare, acceptLocationPrompt };
};

const traceConfig = (pkg) => `
buffers: { size_kb: 131072 fill_policy: RING_BUFFER }
data_sources: { config { name: "linux.process_stats" process_stats_config { scan_all_processes_on_start: true } } }
data_sources: { config { name: "linux.ftrace" ftrace_config {
  ftrace_events: "sched/sched_switch"
  atrace_categories: "gfx" atrace_categories: "view" atrace_categories: "input"
  atrace_apps: "${pkg}"
} } }
write_into_file: true
duration_ms: 600000
`;

/**
 * Unused memory stays counted until the app happens to clean up, so two plays of
 * one build differ by tens of MB. Only an emulator lets us ask for the clean-up.
 */
const cleanUpMemory = (device, pkg) => {
  if (!isEmulator(device.serial)) return;
  // An image with Google Play has no `su`: numbers read without the clean-up are not the same numbers.
  if (!device.shell(`su 0 kill -10 $(pidof ${pkg}) && echo asked; true`).includes('asked')) {
    throw new Error(`${device.serial} did not let us ask the app for a memory clean-up: use an emulator image without Google Play`);
  }
  sleep(1);
};

/**
 * Device uptime, in seconds, at which the screen this step opened said it had its content; null when none did.
 * `match` is the config's `ready.match`, the text of the line the app logs then. The log counts from the boot
 * without the time asleep and /proc/uptime with it: the same on a device kept awake, as `signIn` leaves it.
 */
const readyAt = (log, match, start, end) => {
  const times = log
    .split('\n')
    .filter((line) => line.includes(match))
    .map((line) => Number(line.trim().split(/\s+/)[0]))
    .filter((time) => time >= start && time <= end);
  return times.at(-1) ?? null;
};

const memoryOf = (device, pkg) => {
  cleanUpMemory(device, pkg);
  const report = device.shell(`dumpsys meminfo ${pkg}`);
  const number = (pattern) => Number(report.match(pattern)?.[1] ?? NaN);
  return {
    memoryMb: Math.round(number(/TOTAL PSS:\s+(\d+)/) / 1024),
    javaMb: Math.round(number(/Java Heap:\s+(\d+)/) / 1024),
    views: number(/\bViews:\s+(\d+)/),
  };
};

const pidOf = (device, pkg, stepName) => {
  const pid = Number(device.shell(`pidof ${pkg}; true`).trim().split(' ')[0]);
  if (!pid) throw new Error(`${stepName}: ${pkg} was not running at the end of the step, it crashed or was closed`);
  return pid;
};

/**
 * Plays the steps and writes down when each began, ended and, where the app says so (`ready` in the config), had its
 * content. `proxy` is what the app's requests go through, when the config has `network`: its log says what each step asked for.
 */
const recordSteps = (device, { package: pkg, ready }, flow, out, speed, proxy = null) => {
  if (ready) device.shell('logcat -c');
  const played = flow.steps.map((step) => {
    const command = device.prepare(step.do, step.name);
    // From a second before the step until it ends: finding the next testID stays quick.
    if (speed === 'slow') slowDown(device, step.seconds + 2);
    sleep(1);
    const at = Date.now();
    const start = Number(device.shell(`cat /proc/uptime; ${command}`).split(' ')[0]);
    sleep(step.seconds);
    // On the slow network a step is over when what it asked for has arrived: cut at its seconds, a chat's 2.5 MB
    // read as 473 KB and its wait as none (the first play on an emulator, 2026-12-29).
    if (proxy?.slow && untilQuiet(proxy.log) >= PATIENCE) console.error(`${step.name}: still on the network ${PATIENCE} s after its ${step.seconds}; its requests and bytes are cut there`);
    const end = Number(device.shell('cat /proc/uptime').split(' ')[0]);
    const until = Date.now();
    fs.writeFileSync(path.join(out, `${step.name}.png`), device.adb(['exec-out', 'screencap -p'], { encoding: 'buffer' }));
    return { at, until, step: { name: step.name, pid: pidOf(device, pkg, step.name), start, end, ...memoryOf(device, pkg) } };
  });
  const counts = proxy ? countsOf(fs.readFileSync(proxy.log, 'utf8'), played) : [];
  const log = ready ? device.shell(`logcat -d -v monotonic -s ${ready.tag || 'ReactNativeJS'}:I`) : '';
  const steps = played.map(({ step }, index) => ({ ...step, readyAt: ready ? readyAt(log, ready.match, step.start, step.end) : null, ...counts[index] }));
  fs.writeFileSync(path.join(out, 'steps.json'), JSON.stringify(steps, null, 1));
  return steps;
};

/** Closes the app and opens it where the flow starts, with its animations on. */
const restart = (device, { package: pkg }, flow) => {
  // Reanimated reads the animation scale once, when the app starts, and Maestro
  // leaves it at 0: without this the app under test has no animations at all.
  ANIMATION_SCALES.forEach((scale) => device.shell(`settings put global ${scale} 1`));
  device.shell(launchCommand(pkg));
  flow.open.forEach((step) => device.find(step.waitFor, 'open', 60));
  sleep(3);
};

const TRACE = 'trace.pftrace';
const NETWORK_LOG = 'network.log';
/** The most seconds a slow-network step is given past its own, for what it asked to arrive. */
const PATIENCE = 30;

/** Waits until nothing has passed through the proxy for a second. Answers the seconds it took, PATIENCE at most. */
const untilQuiet = (log, pause = sleep) => {
  let size = fs.statSync(log).size;
  for (let waited = 1; waited <= PATIENCE; waited += 1) {
    pause(1);
    const now = fs.statSync(log).size;
    if (now === size) return waited;
    size = now;
  }
  return PATIENCE;
};

const reverse = (device, port, to = port) => device.adb(['reverse', `tcp:${port}`, `tcp:${to}`]);

/**
 * Puts network.js between the app and its test server for one play, slow when the play is the «network» one.
 * Null when the config has no `network`. `stop` gives the app its straight way back.
 */
const throughProxy = (device, { network, reversePorts: ports }, out, speed, start = startProxy) => {
  if (!network) return null;
  const slow = speed === 'network' ? slowOf(network) : null;
  const proxy = start({ ports, log: path.join(out, NETWORK_LOG), slow });
  const straight = () => ports.forEach((port) => reverse(device, port));
  try {
    ports.forEach((port) => reverse(device, port, proxy.ports[port]));
  } catch (error) {
    straight();
    proxy.stop();
    throw error;
  }
  return { log: proxy.log, slow: Boolean(slow), stop: () => { straight(); proxy.stop(); } };
};

const playOnce = (device, config, flow, out, speed) => {
  const { package: pkg } = config;
  fs.mkdirSync(out, { recursive: true });
  device.shell(`rm -f ${REMOTE_TRACE}`);
  // Before the app opens: a connection made straight to the server would stay quick, and uncounted.
  const proxy = throughProxy(device, config, out, speed);
  try {
    restart(device, config, flow);
    device.adb(['shell', `perfetto --txt -c - -o ${REMOTE_TRACE} --background`], { input: traceConfig(pkg) });
    sleep(2);
    const steps = recordSteps(device, config, flow, out, speed, proxy);
    device.shell('killall -TERM perfetto');
    sleep(2);
    const trace = path.join(out, TRACE);
    device.adb(['pull', REMOTE_TRACE, trace]);
    return { trace, steps };
  } finally {
    proxy?.stop();
  }
};

/** Plays the flow once with the animations off, so that a screen that never rests can be read and its taps remembered. */
const rehearse = (device, { package: pkg }, flow) => {
  ANIMATION_SCALES.forEach((scale) => device.shell(`settings put global ${scale} 0`));
  device.shell(launchCommand(pkg));
  flow.open.forEach((step) => device.find(step.waitFor, 'open', 60));
  sleep(3);
  flow.steps.forEach((step) => {
    device.shell(device.prepare(step.do, step.name));
    sleep(step.seconds);
  });
};

const ANALYZE = ['--from', 'perfetto==0.60.0', 'python', '-I', path.join(__dirname, 'analyze.py')];

const whyAndroid = (dir, stepName) => {
  const steps = JSON.parse(fs.readFileSync(path.join(dir, 'steps.json'), 'utf8'));
  if (!steps.some(({ name }) => name === stepName)) throw new Error(`No step "${stepName}": ${steps.map(({ name }) => name).join(', ')}`);
  const args = [...ANALYZE, 'why', path.join(dir, TRACE), stepName];
  if (spawnSync('uvx', args, { input: JSON.stringify(steps), stdio: ['pipe', 'inherit', 'inherit'] }).status !== 0) throw new Error('The trace could not be read');
};

const analyse = async ({ trace, steps }) => {
  const reading = promisify(execFile)(
    'uvx', [...ANALYZE, trace],
    { encoding: 'utf8', maxBuffer: 1 << 28 },
  );
  reading.child.stdin.end(JSON.stringify(steps));
  return JSON.parse((await reading).stdout);
};

/** `pkg` is the app as this device knows it: on a Simulator, `ios.package` when the config has one. */
const maestroLogin = (serial, config, flow, pkg = config.package, spawn = spawnSync) => {
  const { login } = config;
  const values = Object.entries({ APP_ID: pkg, ...login.env, ...flow.as }).flatMap(([key, value]) => ['-e', `${key}=${value}`]);
  const played = spawn(MAESTRO, ['--device', serial, 'test', ...values, path.join(repoRoot(), login.flow)], { encoding: 'utf8' });
  if (played.status !== 0) throw new Error(`Sign-in failed:\n${(played.stdout || '').slice(-1500)}${played.stderr || played.error || ''}`);
};

const signIn = (device, serial, config, flow, spawn = spawnSync) => {
  const { package: pkg, login } = config;
  device.shell('svc power stayon true; input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard');
  (config.reversePorts || []).forEach((port) => reverse(device, port));
  if (!login) return;
  // An install over the last build keeps the session, and a sign-in costs 40 s:
  // keep it when this tool left it, for this person. Any other one is somebody else's data.
  const who = markOf(pkg, login.env, flow.as);
  // An app that also opens for guests has no `signedOut` screen to tell by: it signs in every time.
  if (!login.signedOut || device.shell(`cat ${SIGNED_IN} 2>/dev/null; true`).trim() !== who) {
    if (!isEmulator(serial)) throw new Error(`${serial} is a real phone, and its session may be its owner's: this tool signs in only on emulators and Simulators`);
    device.shell(`pm clear ${pkg}`);
  } else {
    device.shell(launchCommand(pkg));
    if (device.findAny([login.signedOut, flow.open[0].waitFor], 60) !== login.signedOut) return;
  }
  try {
    maestroLogin(serial, config, flow, pkg, spawn);
  } catch (error) {
    // A device never used before covers the app with it, once.
    if (!device.acceptLocationPrompt?.()) throw error;
    maestroLogin(serial, config, flow, pkg, spawn);
  }
  device.shell(`echo ${who} > ${SIGNED_IN}`);
};

/** Over the last build when it can; one signed with another key has to go first. True when the app's data went with it. */
const install = (device, serial, pkg, apk) => {
  try {
    device.adb(['install', '-r', apk], { stdio: 'pipe' });
    return false;
  } catch (error) {
    if (!isEmulator(serial) || !/INSTALL_FAILED_UPDATE_INCOMPATIBLE/.test(`${error.stdout}${error.stderr}`)) throw error;
    device.adb(['uninstall', pkg]);
    device.adb(['install', apk]);
    return true;
  }
};

const isRelease = (apk) => execFileSync('unzip', ['-l', apk], { encoding: 'utf8', maxBuffer: 1 << 26 }).includes('assets/index.android.bundle');

/**
 * An Android device that plays the builds it is handed. `use` puts one on it: each build keeps a
 * reader of its own, because a fix may move what a screen that never rests was learnt from.
 */
const prepareAndroid = ({ serial, config, flow }, tools = { createDevice, install, isRelease, signIn, rehearse }) => {
  const readers = new Map();
  let installed = null;
  let signedIn = false;
  let current = null;
  const use = (apk, again = false) => {
    if (!readers.has(apk)) {
      if (!tools.isRelease(apk)) throw new Error(`${apk} is a dev client: build the release variant, a dev client's numbers mean nothing`);
      readers.set(apk, { device: tools.createDevice(serial, config.package), rehearsed: false });
    }
    const reader = readers.get(apk);
    current = reader.device;
    if (again || installed !== apk) {
      const wiped = tools.install(current, serial, config.package, apk);
      installed = apk;
      // One install over another keeps the session: signing in for every play would cost more than playing.
      if (!signedIn || wiped) tools.signIn(current, serial, config, flow);
      signedIn = true;
    }
    if (flow.neverRests && !reader.rehearsed) {
      tools.rehearse(current, config, flow);
      reader.rehearsed = true;
    }
    return current;
  };
  return { use, play: (dir, speed) => playOnce(current, config, flow, dir, speed), stop: () => {} };
};

/** Each recording is read by a program that holds it whole in memory: twenty at once would fill the computer. */
const READERS = 4;
const inBatches = async (items, size, work) => {
  const done = [];
  for (let at = 0; at < items.length; at += size) done.push(...await Promise.all(items.slice(at, at + size).map(work)));
  return done;
};

/** The order of the plays: each speed whole, and inside it the sides in turns, so the computer's moods fall on all of them. */
const playsOf = (speeds, plays, sides) =>
  speeds.flatMap((speed) => Array.from({ length: plays }, (_, index) => sides.map((side) => ({ speed, side, play: index + 1 }))).flat());

/** What was asked to be played: one build, or two in turns. */
const sidesOf = ({ apk, js, before, after, out }, simulator) => {
  const single = simulator ? js : apk;
  if (Boolean(before) !== Boolean(after)) throw new Error('--before and --after go together');
  if (before && single) throw new Error(`--before and --after are the two builds: leave ${simulator ? '--js' : '--apk'} out`);
  if (before) return [{ name: 'before', build: before, out: path.join(out, 'before') }, { name: 'after', build: after, out: path.join(out, 'after') }];
  return single ? [{ name: null, build: single, out }] : [];
};

/** Under this much available memory a measurement stops: `memory.floorMb` in the config, 0 for never. */
const MEMORY_FLOOR_MB = 4096;

/** What the computer can still give, in MB; null where nothing says (not Linux). */
const availableMb = (read = () => fs.readFileSync('/proc/meminfo', 'utf8')) => {
  try {
    const kb = read().match(/^MemAvailable:\s+(\d+) kB/m);
    return kb ? Math.round(Number(kb[1]) / 1024) : null;
  } catch {
    return null;
  }
};

/**
 * Why the next play must not start, or null. Memory free at the boot says nothing about an hour later: a test
 * server beside one measurement grew to 12.5 GB while it played, and the computer came within 3 GB of closing
 * every session on it (2026-12-29).
 */
const memoryProblem = (floorMb = MEMORY_FLOOR_MB, available = availableMb()) => {
  // Only a plain 0 turns it off: anything else that is not a number is a config the loader refuses, never «off».
  if (!Number.isFinite(floorMb) || floorMb < 0) throw new Error('memory.floorMb must be a number of MB, 0 for never');
  if (available === null || floorMb === 0 || available >= floorMb) return null;
  return [
    `Stopped before the next play: ${available} MB of memory available, under the floor of ${floorMb} MB (\`memory.floorMb\` in the config).`,
    'This tool has stopped what it started: its trace, its proxy, its driver. The emulator, the display and the test server are yours:',
    'stop the ones you started, see what grew (`ps -eo rss,args --sort=-rss | head`), and measure again. The plays so far are kept, with no result.',
  ].join('\n');
};

/**
 * Plays everything in its order on a session, looking at the memory before each play, and lets go of the session
 * whatever happens. Hands back what was recorded.
 */
const playAll = async (order, session, { plays, both, floorMb, short = memoryProblem, log = console.log }) => {
  const taken = [];
  try {
    for (const { speed, side, play } of order) {
      const problem = short(floorMb);
      if (problem) throw new Error(problem);
      // With two sides every play begins with an install, so both pay the same for it.
      session.use(side.build, both);
      const load = loadPerCore();
      log(`${side.name ? `${side.name}, ` : ''}${speed} run ${play} of ${plays}${load > BUSY_LOAD ? ' (this computer is busy: `compare` will not judge its times)' : ''}`);
      const recording = await session.play(path.join(side.out, `${speed}-${play}`), speed);
      // Work that began under the play counts as much as what was there before it.
      taken.push({ side, speed, recording, load: Math.max(load, loadPerCore()) });
    }
  } finally {
    session.stop();
  }
  return taken;
};

/** Plays every side and leaves each one's result.json. */
const playSides = async (flowName, sides, { device: serial, app, runs: plays = String(RUNS), speeds: asked }) => {
  const config = loadConfig();
  const flow = config.flows[flowName];
  if (!flow) throw new Error(`No flow "${flowName}": ${Object.keys(config.flows).join(', ')}`);
  const simulator = ios.isSimulator(serial);
  if (!(Number(plays) >= 1)) throw new Error(`--runs ${plays} is not a number of plays`);
  const speeds = simulator ? ['fast'] : readSpeeds(asked, slowOf(config.network));
  await takeTurn('measure');
  const free = availableMb();
  console.log(free === null
    ? 'Memory cannot be read on this computer, so nothing watches it.'
    : `${free} MB of memory available; a play starts only with ${config.memory?.floorMb ?? MEMORY_FLOOR_MB} MB or more. This tool starts a trace on the device${config.network ? ', a proxy' : ''} and nothing else: the emulator and any test server are whoever started them's.`);
  const session = simulator
    ? ios.prepareSimulator({ udid: serial, app, out: sides[0].out, config, flow, maestroLogin: (pkg) => maestroLogin(serial, config, flow, pkg) })
    : prepareAndroid({ serial, config, flow });
  const taken = await playAll(playsOf(speeds, Number(plays), sides), session, { plays, both: sides.length > 1, floorMb: config.memory?.floorMb });
  const read = await inBatches(taken, READERS, ({ recording }) => (simulator ? ios.analyse(recording) : analyse(recording)));
  const sitting = `${new Date().toISOString()} ${process.pid}`;
  return sides.map((side) => {
    const mine = (speed) => taken.flatMap((each, index) => (each.side === side && each.speed === speed ? [read[index]] : []));
    const steps = speeds.flatMap((speed) => flow.steps.map(({ name }, index) => {
      const samples = mine(speed).map((steps_) => steps_[index]);
      const metrics = Object.keys(samples[0]).filter((key) => key !== 'name');
      return { name: `${name}${ROW[speed]}`, ...Object.fromEntries(metrics.map((key) => [key, samples.map((sample) => sample[key])])) };
    }));
    const loads = taken.filter((each) => each.side === side).map(({ load }) => load);
    const result = { flow: flowName, device: serial, build: path.resolve(side.build), sitting, loads, steps };
    fs.writeFileSync(path.join(side.out, 'result.json'), JSON.stringify(result, null, 1));
    return result;
  });
};

const needs = (options, simulator) => {
  if (!options.device || !options.out || (simulator && !options.app)) {
    throw new Error('needs --device and --out, with --apk (or --before and --after) on Android; on a Simulator --app, and --js (or --before and --after, two folders of JavaScript)');
  }
};

const run = async (flowName, options) => {
  const simulator = ios.isSimulator(options.device);
  needs(options, simulator);
  const sides = sidesOf(options, simulator);
  if (sides.length === 0) throw new Error(`run needs ${simulator ? '--js' : '--apk'}, or --before and --after`);
  const results = await playSides(flowName, sides, options);
  const plays = Number(options.runs ?? RUNS);
  // Too few plays to judge: a quick look at both.
  if (results.length === 1 || plays < 3) return results.forEach((result) => console.log(table(result)));
  return console.log(compare(results[0], results[1], { minRuns: Math.min(MIN_RUNS, plays), noise: noiseBeside(sides[0].out) }).text);
};

/**
 * The check of this computer kept near two measurements, when somebody made one: DIR/noise beside
 * DIR/before, or beside the folder a pair played in turns was left in (DIR/noise for DIR/fix-1/before).
 */
const noiseBeside = (beforeDir, asked) => {
  const parent = path.dirname(path.resolve(beforeDir));
  const places = asked ? [asked] : [path.join(parent, 'noise'), path.join(path.dirname(parent), 'noise')];
  const file = places.map((place) => path.join(place, NOISE)).find((each) => fs.existsSync(each));
  if (!file && asked) throw new Error(`No noise check in ${asked}: \`measure.js noise <flow> … --out ${asked}\` makes one`);
  return file ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
};

const noise = async (flowName, options) => {
  const simulator = ios.isSimulator(options.device);
  needs(options, simulator);
  const build = simulator ? options.js : options.apk;
  if (!build || options.before || options.after) throw new Error(`noise plays ONE build against itself: ${simulator ? '--js' : '--apk'}`);
  if (Number(options.runs ?? RUNS) < MIN_RUNS) throw new Error(`noise needs ${MIN_RUNS} plays a side, as \`compare\` does`);
  const sides = ['first', 'second'].map((name) => ({ name, build, out: path.join(options.out, name) }));
  const [first, second] = await playSides(flowName, sides, options);
  const found = noiseOf(first, second);
  fs.writeFileSync(path.join(options.out, NOISE), JSON.stringify(found.noise, null, 1));
  console.log(found.text);
};

const filmFlow = async (flowName, { device: serial, apk, out, step, speeds }) => {
  const config = loadConfig();
  const flow = config.flows[flowName];
  if (!flow) throw new Error(`No flow "${flowName}": ${Object.keys(config.flows).join(', ')}`);
  if (!serial || !apk || !out || ios.isSimulator(serial)) throw new Error('film needs --device (an Android one), --apk and --out');
  await takeTurn('measure');
  fs.mkdirSync(out, { recursive: true });
  const device = prepareAndroid({ serial, config, flow }).use(apk);
  const takes = film(device, { flow, stepName: step, speeds: readSpeeds(speeds), out, restart: () => restart(device, config, flow), area: config.film });
  takes.forEach(({ file, blank }) => console.log(`${blank ? `BLANK for ${blank} s` : 'never blank'}   ${file}`));
  console.log('Look at the .png beside each: a scroll that came before the screen was up scrolled the one before.');
};

const USAGE = 'usage: measure.js check | run <flow> --device S (--apk F | --before F --after F | --app DIR --js DIR) --out DIR [--runs N] [--speeds fast|slow|network] | noise <flow> --device S --apk F --out DIR | film <flow> --device S --apk F --out DIR [--step STEP] | compare BEFORE AFTER [--noise DIR] [--runs 3] | why RUN_DIR STEP';

const main = async ([command, ...argv]) => {
  const { rest, options } = parseArgs(argv);
  if (command === 'check') console.log(`Playable: ${Object.keys(loadConfig().flows).join(', ')}`);
  else if (command === 'run') await run(rest[0], options);
  else if (command === 'noise') await noise(rest[0], options);
  else if (command === 'film') await filmFlow(rest[0], options);
  else if (command === 'compare') {
    if (rest.length !== 2) throw new Error(USAGE);
    const [before, after] = rest.map((dir) => JSON.parse(fs.readFileSync(path.join(dir, 'result.json'), 'utf8')));
    console.log(compare(before, after, { minRuns: Number(options.runs ?? MIN_RUNS), noise: noiseBeside(rest[0], options.noise) }).text);
  } else if (command === 'why') {
    if (fs.existsSync(path.join(rest[0], TRACE))) whyAndroid(rest[0], rest[1]);
    else console.log(ios.why(rest[0], rest[1]));
  } else throw new Error(USAGE);
};

if (require.main === module) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { availableMb, centreOf, createDevice, inBatches, install, parseArgs, memoryProblem, pidOf, playAll, playsOf, prepareAndroid, readyAt, recordSteps, sidesOf, signIn, throughProxy, untilQuiet };
