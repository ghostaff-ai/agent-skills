#!/usr/bin/env node
/**
 * Plays one flow of .agents/smooth.config.json on an Android device and records
 * how smooth each step was.
 *
 *   node scripts/smooth/measure.js run tournament --device emulator-5574 --apk base.apk --out DIR/before
 *   node scripts/smooth/measure.js compare DIR/before DIR/after
 *
 * `run` installs the build, signs the fixture in, then plays the flow RUNS times
 * from a fresh start of the app, with a system trace (Perfetto) of each. It
 * leaves result.json, the traces and a screenshot of every step's end in --out.
 *
 *   node scripts/smooth/measure.js why DIR/before/run-1 open    where a step's time went
 *   node scripts/smooth/measure.js check                    is the config playable?
 *
 * `--runs 1` is a quick look, about a minute; `compare` wants three.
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
const { BUSY_LOAD, compare, table } = require('./compare.js');
const { loadConfig, repoRoot } = require('./config.js');

const RUNS = 3;
const MAESTRO = process.env.MAESTRO || path.join(os.homedir(), '.maestro/bin/maestro');
const REMOTE_TRACE = '/data/misc/perfetto-traces/smooth.pftrace';
/** Who this tool last signed in on the device. */
const SIGNED_IN = '/data/local/tmp/smooth-signed-in';
const ANIMATION_SCALES = ['animator_duration_scale', 'transition_animation_scale', 'window_animation_scale'];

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

/** Centre of the first node with this testID in a uiautomator dump, or null. */
const centreOf = (xml, testId) => {
  const node = xml.match(/<node [^>]*>/g)?.find((candidate) => candidate.includes(`resource-id="${testId}"`));
  const bounds = node?.match(/bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/)?.slice(1).map(Number);
  return bounds ? [(bounds[0] + bounds[2]) / 2, (bounds[1] + bounds[3]) / 2] : null;
};

/** Close the app and open it from nothing, as a tap on its icon does. */
const launchCommand = (pkg) => `am force-stop ${pkg}; monkey -p ${pkg} -c android.intent.category.LAUNCHER 1 >/dev/null 2>&1`;

const createDevice = (serial, pkg, exec = execFileSync) => {
  const adb = (args, options = {}) =>
    exec('adb', ['-s', serial, ...args], { encoding: 'utf8', maxBuffer: 1 << 28, ...options });
  const shell = (command) => adb(['shell', command]);
  const screen = () => {
    shell('uiautomator dump /sdcard/smooth.xml >/dev/null 2>&1; true');
    return shell('cat /sdcard/smooth.xml');
  };
  /** Which of these testIDs shows first. */
  const findAny = (testIds, timeout) => {
    const until = Date.now() + timeout * 1000;
    do {
      const xml = screen();
      const shown = testIds.find((testId) => centreOf(xml, testId));
      if (shown) return shown;
      sleep(1);
    } while (Date.now() < until);
    throw new Error(`None of ${testIds.join(', ')} appeared on ${serial}`);
  };
  const find = (testId, timeout = 30) => {
    findAny([testId], timeout);
    // Read again: the first sight of it may be mid-transition.
    return centreOf(screen(), testId) ?? centreOf(screen(), testId);
  };
  const [width, height] = shell('wm size').match(/(\d+)x(\d+)\s*$/).slice(1).map(Number);

  /** What the step will do, found BEFORE its clock starts: looking for a testID stalls the app. */
  const prepare = (action) => {
    if (action.tap) {
      const [x, y] = find(action.tap);
      return `input tap ${x} ${y}`;
    }
    if (action.link) return `am start -a android.intent.action.VIEW -d '${action.link}' ${pkg} >/dev/null`;
    if (action.launch) return launchCommand(pkg);
    if (action.key) return `input keyevent ${action.key}`;
    if (action.scroll) {
      const swipe = `input swipe ${width / 2} ${Math.round(height * 0.75)} ${width / 2} ${Math.round(height * 0.3)} 150`;
      return Array(action.scroll).fill(swipe).join('; sleep 0.4; ');
    }
    throw new Error(`Unknown action ${JSON.stringify(action)}`);
  };
  return { adb, shell, find, findAny, prepare };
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

const memoryOf = (device, pkg) => {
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

const playOnce = (device, config, flow, out) => {
  const { package: pkg } = config;
  fs.mkdirSync(out, { recursive: true });
  // Reanimated reads the animation scale once, when the app starts, and Maestro
  // leaves it at 0: without this the app under test has no animations at all.
  ANIMATION_SCALES.forEach((scale) => device.shell(`settings put global ${scale} 1`));
  device.shell(`rm -f ${REMOTE_TRACE}; ${launchCommand(pkg)}`);
  flow.open.forEach((step) => device.find(step.waitFor, 60));
  sleep(3);
  device.adb(['shell', `perfetto --txt -c - -o ${REMOTE_TRACE} --background`], { input: traceConfig(pkg) });
  sleep(2);
  const steps = flow.steps.map((step) => {
    const command = device.prepare(step.do);
    sleep(1);
    const start = Number(device.shell(`cat /proc/uptime; ${command}`).split(' ')[0]);
    sleep(step.seconds);
    const end = Number(device.shell('cat /proc/uptime').split(' ')[0]);
    fs.writeFileSync(path.join(out, `${step.name}.png`), device.adb(['exec-out', 'screencap -p'], { encoding: 'buffer' }));
    return { name: step.name, pid: pidOf(device, pkg, step.name), start, end, ...memoryOf(device, pkg) };
  });
  fs.writeFileSync(path.join(out, 'steps.json'), JSON.stringify(steps, null, 1));
  device.shell('killall -TERM perfetto');
  sleep(2);
  const trace = path.join(out, 'trace.pftrace');
  device.adb(['pull', REMOTE_TRACE, trace]);
  return { trace, steps };
};

const ANALYZE = ['--from', 'perfetto==0.60.0', 'python', '-I', path.join(__dirname, 'analyze.py')];

const why = (dir, stepName) => {
  const steps = JSON.parse(fs.readFileSync(path.join(dir, 'steps.json'), 'utf8'));
  if (!steps.some(({ name }) => name === stepName)) throw new Error(`No step "${stepName}": ${steps.map(({ name }) => name).join(', ')}`);
  const args = [...ANALYZE, 'why', path.join(dir, 'trace.pftrace'), stepName];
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

const signIn = (device, serial, config, flow, spawn = spawnSync) => {
  const { package: pkg, login } = config;
  device.shell('svc power stayon true; input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard');
  (config.reversePorts || []).forEach((port) => device.adb(['reverse', `tcp:${port}`, `tcp:${port}`]));
  if (!login) return;
  // An install over the last build keeps the session, and a sign-in costs 40 s:
  // keep it when this tool left it, for this person. Any other one is somebody else's data.
  const who = markOf(pkg, login.env, flow.as);
  // An app that also opens for guests has no `signedOut` screen to tell by: it signs in every time.
  if (!login.signedOut || device.shell(`cat ${SIGNED_IN} 2>/dev/null; true`).trim() !== who) {
    if (!isEmulator(serial)) throw new Error(`${serial} is a real phone: its session may be its owner's, so this tool signs in only on emulators`);
    device.shell(`pm clear ${pkg}`);
  } else {
    device.shell(launchCommand(pkg));
    if (device.findAny([login.signedOut, flow.open[0].waitFor], 60) !== login.signedOut) return;
  }
  const values = Object.entries({ APP_ID: pkg, ...login.env, ...flow.as }).flatMap(([key, value]) => ['-e', `${key}=${value}`]);
  const played = spawn(MAESTRO, ['--device', serial, 'test', ...values, path.join(repoRoot(), login.flow)], { encoding: 'utf8' });
  if (played.status !== 0) throw new Error(`Sign-in failed:\n${(played.stdout || '').slice(-1500)}${played.stderr || played.error || ''}`);
  device.shell(`echo ${who} > ${SIGNED_IN}`);
};

/** Over the last build when it can; one signed with another key has to go first. */
const install = (device, serial, pkg, apk) => {
  try {
    device.adb(['install', '-r', apk], { stdio: 'pipe' });
  } catch (error) {
    if (!isEmulator(serial) || !/INSTALL_FAILED_UPDATE_INCOMPATIBLE/.test(`${error.stdout}${error.stderr}`)) throw error;
    device.adb(['uninstall', pkg]);
    device.adb(['install', apk]);
  }
};

const run = async (flowName, { device: serial, apk, out, runs: plays = String(RUNS) }) => {
  const config = loadConfig();
  const flow = config.flows[flowName];
  if (!flow) throw new Error(`No flow "${flowName}": ${Object.keys(config.flows).join(', ')}`);
  if (!serial || !apk || !out) throw new Error('run needs --device, --apk and --out');
  if (!execFileSync('unzip', ['-l', apk], { encoding: 'utf8', maxBuffer: 1 << 26 }).includes('assets/index.android.bundle')) {
    throw new Error(`${apk} is a dev client: build the release variant, a dev client's numbers mean nothing`);
  }
  const device = createDevice(serial, config.package);
  install(device, serial, config.package, apk);
  signIn(device, serial, config, flow);
  const loads = [];
  const recordings = Array.from({ length: Number(plays) }, (_, i) => {
    const load = loadPerCore();
    console.log(`run ${i + 1} of ${plays}${load > BUSY_LOAD ? ' (this computer is busy: `compare` will not judge its times)' : ''}`);
    loads.push(load);
    return playOnce(device, config, flow, path.join(out, `run-${i + 1}`));
  });
  const runs = await Promise.all(recordings.map((recording) => analyse(recording)));
  const steps = flow.steps.map(({ name }, index) => {
    const samples = runs.map((steps_) => steps_[index]);
    const metrics = Object.keys(samples[0]).filter((key) => key !== 'name');
    return { name, ...Object.fromEntries(metrics.map((key) => [key, samples.map((sample) => sample[key])])) };
  });
  const result = { flow: flowName, device: serial, apk: path.resolve(apk), loads, steps };
  fs.writeFileSync(path.join(out, 'result.json'), JSON.stringify(result, null, 1));
  console.log(table(result));
};

const main = async ([command, ...argv]) => {
  const { rest, options } = parseArgs(argv);
  if (command === 'check') console.log(`Playable: ${Object.keys(loadConfig().flows).join(', ')}`);
  else if (command === 'run') await run(rest[0], options);
  else if (command === 'why') why(rest[0], rest[1]);
  else if (command === 'compare') {
    const [before, after] = rest.map((dir) => JSON.parse(fs.readFileSync(path.join(dir, 'result.json'), 'utf8')));
    console.log(compare(before, after).text);
  } else throw new Error('usage: measure.js check | run <flow> --device S --apk F --out DIR | why RUN_DIR STEP | compare BEFORE AFTER');
};

if (require.main === module) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { centreOf, createDevice, install, parseArgs, pidOf, signIn };
