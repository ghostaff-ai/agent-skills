// skills/decision-deck/page.html: the two ways out of a card's options. The page's own
// script runs here against a stand-in for the browser and for the deck's database, so
// what is pinned is what gets saved and what the person is then shown, not how it looks.
//
// Run with: node --test scripts/__tests__/decision-deck-page.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const PAGE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../skills/decision-deck/page.html');
const html = fs.readFileSync(PAGE, 'utf8');
const SCRIPT = html.match(/<script>([\s\S]*?)<\/script>/)[1];

/** As much of an element as the page's script touches. */
class El {
  constructor(tag, id) {
    Object.assign(this, { tag, id, children: [], className: '', value: '', hidden: false, style: {}, focused: false, own: '' });
    this.classList = { add: () => {}, remove: () => {} };
  }
  get textContent() { return this.own + this.children.map((child) => child.textContent).join(''); }
  set textContent(text) { this.own = String(text); this.children = []; }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = nodes; this.own = ''; }
  setAttribute() {}
  addEventListener() {}
  focus() { this.focused = true; }
  all() { return this.children.flatMap((child) => [child, ...child.all()]); }
  querySelector(tag) { return this.all().find((node) => node.tag === tag) ?? null; }
  querySelectorAll(tag) { return this.all().filter((node) => node.tag === tag); }
}

const CARD = {
  order: 1, question: 'Which queue?', pick: 'a', mode: 'buttons',
  options: [{ id: 'a', label: 'One queue', action: 'One' }, { id: 'b', label: 'Two queues', action: 'Two' }],
};

/** The page, loaded, with its cards and earlier answers arrived. `saved` is every answer it wrote. */
const open = async ({ cards = [CARD], answers = {}, canEdit = true } = {}) => {
  const byId = Object.fromEntries([...html.matchAll(/id="([\w-]+)"/g)].map(([, id]) => [id, new El('div', id)]));
  const saved = [];
  const docs = (rows) => ({ docs: Object.entries(rows).map(([id, data]) => ({ id, data: () => data })) });
  const db = {
    doc: () => ({ onSnapshot: () => {} }),
    collection: (name) => ({
      onSnapshot: (next) => next(docs(name === 'cards' ? Object.fromEntries(cards.map((card, i) => [`c${i + 1}`, card])) : answers)),
      doc: (id) => ({ set: async (doc) => { saved.push({ id, ...doc }); } }),
    }),
  };
  const use = async (what) => (what === 'db' ? db : { id: async () => 'me', canEdit: async () => canEdit });
  const context = {
    document: { getElementById: (id) => byId[id], createElement: (tag) => new El(tag), createTextNode: (text) => Object.assign(new El('#text'), { own: text }), addEventListener: () => {} },
    window: { claude: { use } },
    performance: { now: () => 0 }, setTimeout: () => 0, clearTimeout: () => {}, Date, Object, String, Math,
  };
  vm.runInNewContext(SCRIPT, context);
  await new Promise((resolve) => setImmediate(resolve));
  const stage = byId.stage;
  const button = (text) => stage.all().find((node) => node.tag === 'button' && node.textContent === text);
  const press = async (text) => {
    assert.ok(button(text), `no «${text}» button on: ${stage.all().filter((node) => node.tag === 'button').map((node) => node.textContent).join(' | ')}`);
    button(text).onclick();
    await new Promise((resolve) => setImmediate(resolve));
  };
  return { stage, saved, press, button, note: () => stage.querySelector('textarea'), toast: byId['toast-text'] };
};

test('«I need to know something first» saves a question, not an answer among the options', async () => {
  const page = await open();
  await page.press('I need to know something first');
  assert.match(page.note().placeholder, /need to know/);
  page.note().value = '  how many measure at once?  ';
  await page.press('Ask this');
  assert.equal(page.saved.length, 1);
  const { id, choice, label, note, followed_pick: followedPick, via, active } = page.saved[0];
  assert.deepEqual({ id, choice, label, note, followedPick, via, active },
    { id: 'c1', choice: 'question', label: 'how many measure at once?', note: 'how many measure at once?', followedPick: false, via: 'button', active: true });
  assert.match(page.stage.textContent, /You asked: how many measure at once\?/, 'the end screen says it was a question');
  assert.doesNotMatch(page.stage.textContent, /You chose/);
});

test('«Something else…» saves the person\'s own answer as "other"', async () => {
  const page = await open();
  await page.press('Something else…');
  assert.match(page.note().placeholder, /want instead/);
  page.note().value = 'neither: no queue';
  await page.press('Send this answer');
  assert.deepEqual([page.saved[0].choice, page.saved[0].label, page.saved[0].note], ['other', 'neither: no queue', 'neither: no queue']);
  assert.match(page.stage.textContent, /You chose: neither: no queue/);
});

test('an empty note is not sent, and Back returns to the options with nothing saved', async () => {
  const page = await open();
  for (const [way, send] of [['I need to know something first', 'Ask this'], ['Something else…', 'Send this answer']]) {
    await page.press(way);
    page.note().value = '   ';
    await page.press(send);
    assert.equal(page.saved.length, 0, way);
    assert.ok(page.note().focused, 'it asks for the words instead');
    await page.press('Back');
    assert.ok(page.button('One') && !page.note(), 'the options are back');
  }
});

test('both ways out are offered after «Other options» too, and on a card that asks before showing the pick', async () => {
  const swipe = await open({ cards: [{ ...CARD, mode: 'swipe' }] });
  await swipe.press('← Other options');
  await swipe.press('I need to know something first');
  swipe.note().value = 'why two?';
  await swipe.press('Ask this');
  assert.deepEqual([swipe.saved[0].choice, swipe.saved[0].via], ['question', 'button']);

  const high = await open({ cards: [{ ...CARD, stakes: 'high' }] });
  assert.ok(high.button('I need to know something first') && high.button('Something else…'));
});

test('somebody the deck is not for is offered neither', async () => {
  const page = await open({ canEdit: false });
  assert.equal(page.button('I need to know something first'), undefined);
  assert.equal(page.button('Something else…'), undefined);
  assert.match(page.stage.textContent, /Only the person this deck is for/);
});

test('an option chosen the ordinary way still says which, and whether it was the pick', async () => {
  const page = await open();
  await page.press('Two');
  assert.deepEqual([page.saved[0].choice, page.saved[0].followed_pick, page.saved[0].note], ['b', false, '']);
  assert.match(page.stage.textContent, /You chose: Two queues/);
});
