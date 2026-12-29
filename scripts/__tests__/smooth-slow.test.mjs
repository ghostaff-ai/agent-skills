// The slow phone and the hurried scroll: scripts/smooth/slow.js and film.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { readSpeeds, slowDown } = require('../smooth/slow.js');
const { blankSeconds } = require('../smooth/film.js');

test('both speeds are played unless one is asked for by its name', () => {
  assert.deepEqual(readSpeeds(undefined), ['fast', 'slow']);
  assert.deepEqual(readSpeeds('slow'), ['slow']);
  assert.throws(() => readSpeeds('medium'), /--speeds takes/);
});

test('the phone is slowed for the seconds asked and no longer, and one that cannot be is an error', () => {
  const calls = [];
  const device = (answer) => ({ serial: 'emulator-5554', shell: (command) => { calls.push(command); return answer; } });
  slowDown(device('12\n'), 6.5);
  assert.match(calls[0], /top-app\/cgroup\.procs/);
  assert.match(calls[0], /timeout 7 /, 'the loops end by themselves');
  assert.match(calls[0], /setsid/, 'without it they die with the adb shell that started them');
  assert.throws(() => slowDown(device('0\n'), 5), /did not let us slow it down/);
});

const [WIDTH, HEIGHT] = [180, 400];
/** A page in greys: bars top and bottom always, and whatever `paint` puts between them. */
const frame = (paint = () => {}) => {
  const page = Buffer.alloc(WIDTH * HEIGHT, 250);
  page.fill(60, 0, WIDTH * 60);
  page.fill(90, WIDTH * 370);
  for (let y = 0; y < HEIGHT; y += 1) page[y * WIDTH + WIDTH - 2] = 120;
  paint(page);
  return page;
};

test('a page is blank when nothing but its bars and its scroll bar is drawn', () => {
  const card = frame((page) => page.fill(30, WIDTH * 200 + 40, WIDTH * 200 + 90));
  const greyBoxes = frame((page) => { for (let y = 150; y < 200; y += 1) page.fill(236, y * WIDTH + 20, y * WIDTH + 150); });
  assert.equal(blankSeconds(Buffer.concat(Array(30).fill(card))), 0);
  assert.equal(blankSeconds(Buffer.concat(Array(30).fill(greyBoxes))), 0, 'grey boxes say something is coming');
  assert.equal(blankSeconds(Buffer.concat([...Array(30).fill(card), ...Array(15).fill(frame())])), 0.5);
});

test('where the app keeps its bars is the config\'s to say', () => {
  const lowCard = frame((page) => page.fill(30, WIDTH * 350 + 40, WIDTH * 350 + 90));
  assert.equal(blankSeconds(Buffer.concat(Array(30).fill(lowCard))), 1, 'under the default bottom bar: not looked at');
  assert.equal(blankSeconds(Buffer.concat(Array(30).fill(lowCard)), { bottom: 0.9 }), 0);
});
