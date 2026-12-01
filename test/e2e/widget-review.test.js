// The chat widget in review mode: it tells the owner a change is waiting and where to decide, and it can
// never approve anything itself (the widget is AI-written code: Accept and Reject are console-only, SEC-14).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { ROOT } from '../../test-fixtures/helpers/helpers.js';

const source = fs.readFileSync(path.join(ROOT, 'seed', 'public', 'chat.js'), 'utf8');
const tick = () => new Promise((r) => setImmediate(r));
const ID = 'AbCdEfGhIjKlMnOpQrStUv';

function makeElement() {
  const listeners = {};
  return {
    hidden: false, disabled: false, textContent: '', value: '', children: [], attributes: {},
    addEventListener(type, fn) { (listeners[type] ??= []).push(fn); },
    setAttribute(k, v) { this.attributes[k] = String(v); },
    replaceChildren(...c) { this.children = c; this.textContent = ''; },
    append(...c) { this.children.push(...c); },
    focus() {},
    fire(type, ev = {}) { for (const fn of listeners[type] ?? []) fn({ preventDefault() {}, ...ev }); },
  };
}

class FakeEventSource {
  static instances = [];
  constructor(url) { this.url = url; this.closed = false; this.listeners = {}; this.readyState = 1; FakeEventSource.instances.push(this); }
  addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
  close() { this.closed = true; this.readyState = 2; }
  emit(type, data) { for (const fn of this.listeners[type] ?? []) fn({ data: JSON.stringify(data), lastEventId: '1' }); }
}

function load() {
  FakeEventSource.instances = [];
  const ids = ['chat-chips', 'chat-panel', 'chat-form', 'chat-input', 'chat-log', 'chat-cancel', 'chat-output', 'chat-send'];
  const els = Object.fromEntries(ids.map((id) => [id, makeElement()]));
  const fetches = [];
  const timers = [];
  const reloads = [];
  const sandbox = {
    document: { getElementById: (id) => els[id] ?? null, createElement: () => makeElement() },
    fetch: async (url, opts) => {
      fetches.push({ url, opts });
      return { ok: true, status: 202, json: async () => ({ id: ID }) };
    },
    EventSource: FakeEventSource,
    location: { reload: () => reloads.push(1) },
    setTimeout: (fn, ms) => (timers.push({ fn, ms }), timers.length),
    clearTimeout: () => {},
    console,
  };
  vm.runInNewContext(source, sandbox);
  return { els, fetches, timers, reloads, es: () => FakeEventSource.instances.at(-1) };
}

const submit = async (w) => {
  w.els['chat-input'].value = 'Make it navy';
  w.els['chat-form'].fire('submit');
  await tick();
};
const log = (w) => w.els['chat-log'];
const linkTo = (w, href) => log(w).children.find((c) => c && c.href === href);

test('when a change is ready for review the widget says so and points to the recovery console', async () => {
  const w = load();
  await submit(w);
  w.es().emit('review', { summary: 'Made the page navy.', files: ['public/style.css'] });
  const text = log(w).textContent;
  assert.match(text, /ready/i);
  assert.match(text, /approval|approve|accept/i);
  assert.match(text, /Recovery Console/i);
  assert.ok(text.includes('Made the page navy.'), 'it says what is waiting');
  assert.ok(linkTo(w, '/_evolv'), 'a link to the console pointer page is offered');
});

test('while it waits the widget stays locked with Cancel available, keeps listening, and does not reload', async () => {
  const w = load();
  await submit(w);
  w.es().emit('review', { summary: 'Made the page navy.', files: [] });
  assert.equal(w.els['chat-send'].disabled, true);
  assert.equal(w.els['chat-input'].disabled, true);
  assert.equal(w.els['chat-cancel'].hidden, false);
  assert.equal(w.es().closed, false, 'the stream stays open so it hears the decision');
  assert.deepEqual(w.timers, [], 'no reload is scheduled');
  assert.deepEqual(w.reloads, []);
});

test('once the owner accepts, the widget reloads the page as before', async () => {
  const w = load();
  await submit(w);
  w.es().emit('review', { summary: 'Made the page navy.', files: [] });
  w.es().emit('promoting', {});
  w.es().emit('done', { version: 2, summary: 'Made the page navy.' });
  assert.match(log(w).textContent, /Made the page navy\./);
  assert.match(log(w).textContent, /Reloading/i);
  assert.equal(w.timers.length, 1);
  w.timers[0].fn();
  assert.deepEqual(w.reloads, [1]);
});

test('if the owner rejects it, the widget says so, unlocks, and does not reload', async () => {
  const w = load();
  await submit(w);
  w.es().emit('review', { summary: 'Made the page navy.', files: [] });
  w.es().emit('failed', { code: 'rejected', message: 'You rejected this change. Your app was not changed.' });
  assert.equal(log(w).textContent, 'You rejected this change. Your app was not changed.');
  assert.equal(w.els['chat-send'].disabled, false);
  assert.equal(w.els['chat-input'].disabled, false);
  assert.equal(w.els['chat-cancel'].hidden, true);
  assert.deepEqual(w.reloads, []);
  assert.deepEqual(w.timers, []);
});

test('a review that expires is explained the same way', async () => {
  const w = load();
  await submit(w);
  w.es().emit('review', { summary: 'x', files: [] });
  w.es().emit('failed', { code: 'review_expired', message: 'The review timed out: the change was not accepted or rejected within 30 minutes, so it was discarded. Your app was not changed.' });
  assert.match(log(w).textContent, /timed out/);
  assert.equal(w.els['chat-send'].disabled, false);
});

test('a review event with missing or odd data still gives a sensible message', async () => {
  for (const data of [{}, { summary: 5 }, { summary: null, files: 'x' }, { summary: '<b>bold</b>' }]) {
    const w = load();
    await submit(w);
    w.es().emit('review', data);
    assert.match(log(w).textContent, /ready/i);
    assert.match(log(w).textContent, /Recovery Console/i);
  }
});

test('Cancel still works while the change waits', async () => {
  const w = load();
  await submit(w);
  w.es().emit('review', { summary: 'x', files: [] });
  w.els['chat-cancel'].fire('click');
  await tick();
  assert.equal(w.fetches.at(-1).url, `/_evolv/api/changes/${ID}/cancel`);
  assert.equal(w.fetches.at(-1).opts.method, 'POST');
});

test('SEC-14: the widget has no way to approve: it only ever talks to the three change routes', async () => {
  const w = load();
  await submit(w);
  w.es().emit('review', { summary: 'x', files: [] });
  w.els['chat-cancel'].fire('click');
  await tick();
  for (const f of w.fetches) assert.match(f.url, /^\/_evolv\/api\/changes(\/[A-Za-z0-9_-]+\/cancel)?$/, f.url);
  const code = source.replace(/\/\/.*$/gm, '');
  assert.ok(!/\/review|accept|approve\(|\/versions|\/reset/.test(code.replace(/approval|approve /gi, '')), 'no approval or history routes in the widget');
  assert.ok(!/localhost:|127\.0\.0\.1:|:3002|:3003/.test(code), 'it does not call the console origin or the preview');
});
