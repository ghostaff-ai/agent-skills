/**
 * Films somebody in a hurry: a step that opens a screen, and hard scrolls right after
 * it. Says for how long the page was blank, which no number of measure.js shows.
 */
const { execFileSync } = require('child_process');
const path = require('path');
const { slowDown } = require('./slow.js');

const TAKES = 2;
const SECONDS = 6;
const REMOTE_FILM = '/sdcard/smooth.mp4';
const [WIDTH, HEIGHT, FPS] = [180, 400, 30];
/** The part between the app's bars and tabs, as parts of the height (`film.top`, `film.bottom` in the config); the scroll bar at the edge stays out. */
const AREA = { top: 0.28, bottom: 0.87 };
/** Shades between the lightest and the darkest point of a page with nothing on it. */
const FLAT = 8;

const isBlank = (frame, area) => {
  let [darkest, lightest] = [255, 0];
  for (let y = Math.round(HEIGHT * area.top); y < Math.round(HEIGHT * area.bottom); y += 1) {
    for (let x = 6; x < WIDTH - 6; x += 2) {
      const shade = frame[y * WIDTH + x];
      if (shade < darkest) darkest = shade;
      if (shade > lightest) lightest = shade;
    }
    if (lightest - darkest >= FLAT) return false;
  }
  return true;
};

/** Seconds of blank page in raw grey frames. */
const blankSeconds = (film, area = AREA) => {
  let blank = 0;
  for (let at = 0; at + WIDTH * HEIGHT <= film.length; at += WIDTH * HEIGHT) {
    if (isBlank(film.subarray(at, at + WIDTH * HEIGHT), { ...AREA, ...area })) blank += 1;
  }
  return Number((blank / FPS).toFixed(1));
};

const ffmpeg = (...args) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args], { maxBuffer: 1 << 29 });

/** One take. `restart` leaves the app where the flow begins. */
const take = (device, { flow, stepName, speed, file, restart, area }) => {
  const index = flow.steps.findIndex(({ name }) => name === stepName);
  restart();
  flow.steps.slice(0, index).forEach((step) => device.shell(`${device.prepare(step.do, step.name)}; sleep ${step.seconds}`));
  const open = device.prepare(flow.steps[index].do, stepName);
  const scroll = device.prepare({ scroll: 8 }, stepName).replaceAll('; sleep 0.4', '');
  if (speed === 'slow') slowDown(device, SECONDS + 2);
  device.shell(`screenrecord --bit-rate 16000000 --time-limit ${SECONDS} ${REMOTE_FILM} & sleep 1.5; ${open}; sleep 0.1; ${scroll}; wait`);
  device.adb(['pull', REMOTE_FILM, file]);
  ffmpeg('-ss', '1.4', '-t', '4', '-i', file, '-vf', 'fps=5,scale=150:-2,tile=10x2:color=white', '-frames:v', '1', file.replace('.mp4', '.png'));
  return blankSeconds(ffmpeg('-i', file, '-vf', `fps=${FPS},scale=${WIDTH}:${HEIGHT},format=gray`, '-f', 'rawvideo', '-'), area);
};

const film = (device, { flow, stepName = flow.steps[0].name, speeds, out, restart, area }) => {
  if (!flow.steps.some(({ name }) => name === stepName)) throw new Error(`No step "${stepName}": ${flow.steps.map(({ name }) => name).join(', ')}`);
  return speeds.flatMap((speed) => Array.from({ length: TAKES }, (_, i) => {
    const file = path.join(out, `${stepName}-${speed}-${i + 1}.mp4`);
    return { file, blank: take(device, { flow, stepName, speed, file, restart, area }) };
  }));
};

module.exports = { blankSeconds, film };
