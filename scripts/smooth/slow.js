/**
 * Makes an emulator behave like an old phone while a step is played. This
 * computer hides what only a slow phone shows: a profile screen opened in half the
 * time with its lower part drawn later, and on a slow phone the first scroll found up
 * to a second of blank page (2026-12-24).
 *
 * Busy loops share the app's own slice of the processor (Android's «top-app» group),
 * so the app gets about a quarter of it. They end by themselves: nothing is left
 * running if this tool dies.
 */
const GROUP = '/dev/cpuctl/top-app/cgroup.procs';
/** Per core. With three beside it, a thread gets a quarter of its core. */
const LOOPS_PER_CORE = 3;

const SPEEDS = ['fast', 'slow'];
/** A third one, played only where the config says what a slow network is (network.js): the phone at full speed, its answers late. */
const NETWORK = 'network';

const LOOP = 'while :; do :; done';

/** In a session of their own: the ones an `adb shell` starts die with it. Answers how many are running. */
const slowCommand = (seconds) => {
  const loops = `echo $$ > ${GROUP} && i=0 && while [ $i -lt $(($(nproc) * ${LOOPS_PER_CORE})) ]; do timeout ${seconds} sh -c "${LOOP}" & i=$((i+1)); done; wait`;
  return `su 0 setsid sh -c '${loops}' >/dev/null 2>&1 </dev/null & sleep 0.3; ps -A -o ARGS | grep -c '^sh -c ${LOOP}'; true`;
};

/** Slows the app for this many seconds, or fails: a «slow» play at full speed would hide what it is for. */
const slowDown = (device, seconds) => {
  if (!(Number(device.shell(slowCommand(Math.ceil(seconds)))) >= LOOPS_PER_CORE)) {
    throw new Error(`${device.serial} did not let us slow it down: use an emulator image without Google Play`);
  }
};

/** `slowNetwork` is whether this repo's config describes one. */
const readSpeeds = (value, slowNetwork = false) => {
  const known = slowNetwork ? [...SPEEDS, NETWORK] : SPEEDS;
  const speeds = value ? value.split(',') : known;
  if (!slowNetwork && speeds.includes(NETWORK)) throw new Error('--speeds network needs `network.roundTripMs` or `network.kbps` in the config: what a slow network is, for this app');
  if (!speeds.every((speed) => known.includes(speed))) throw new Error(`--speeds takes ${known.join(', ')}, not "${value}"`);
  return speeds;
};

module.exports = { readSpeeds, slowDown };
