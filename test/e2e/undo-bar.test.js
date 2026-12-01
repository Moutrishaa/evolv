// The undo/redo bar page (console/undo-frame.html + undo-frame.js), shown in a small iframe in the corner of
// the owner's app page (MVP PRD section 19). The AI-written app page contains none of its code. These tests
// run the real script against a fake browser.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { ROOT } from '../../test-fixtures/helpers/helpers.js';

const KEY = '7b'.repeat(32);
const source = fs.readFileSync(path.join(ROOT, 'console', 'undo-frame.js'), 'utf8');
const html = fs.readFileSync(path.join(ROOT, 'console', 'undo-frame.html'), 'utf8');
const APP = 'http://127.0.0.1:3000';

const VERSIONS = {
  current: 3,
  undoable: 3,
  redoable: null,
  versions: [
    { id: 3, time: '2026-11-27T10:03:00+00:00', summary: 'Made the heading bigger.', request: 'Make the heading bigger', files: [], tokens: 10 },
    { id: 2, time: '2026-11-27T10:02:00+00:00', summary: 'Made it navy.', request: 'Make it navy', files: [], tokens: 10 },
    { id: 1, time: '2026-11-27T10:00:00+00:00', summary: 'Initial seed app' },
  ],
};

function start({ history = VERSIONS, signedIn = true, visibility = 'supported', ancestor = APP, post = { status: 200, body: { version: { id: 4, summary: 'Undid version 3: Made the heading bigger.' } } }, postGate = null, scrollHeight = 72 } = {}) {
  const registry = {};
  const fetches = [];
  const intervals = [];
  const timeouts = [];
  const posted = [];
  const observers = [];
  let current = history;
  const mk = (tag = 'div') => {
    const e = {
      tag, children: [], listeners: {}, hidden: false, disabled: false, textContent: '', title: '', attrs: {}, style: {}, className: '',
      addEventListener(type, fn) { (e.listeners[type] ??= []).push(fn); },
      async fire(type) { for (const fn of e.listeners[type] ?? []) await fn({}); },
      click() { return e.fire('click'); },
      append(...c) { e.children.push(...c); },
      replaceChildren(...c) { e.children = c; },
      setAttribute(k, v) { e.attrs[k] = String(v); },
    };
    return e;
  };
  const byId = (id) => (registry[id] ??= mk());
  const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
  const sandbox = {
    document: { getElementById: byId, createElement: mk, documentElement: { get scrollHeight() { return scrollHeight; } } },
    window: { parent: { postMessage: (msg, origin) => posted.push({ msg: JSON.parse(JSON.stringify(msg)), origin }) } },
    location: { ancestorOrigins: ancestor ? [ancestor] : undefined },
    localStorage: { getItem: () => (signedIn ? KEY : null), setItem() {} },
    fetch: async (url, opts = {}) => {
      fetches.push({ url, opts });
      if (url === '/api/versions' && !opts.method) return reply(200, current);
      if (opts.method === 'POST') {
        if (postGate) await postGate;
        return reply(post.status, post.body);
      }
      return reply(404, {});
    },
    setInterval: (fn, ms) => (intervals.push({ fn, ms }), intervals.length),
    clearInterval() {},
    setTimeout: (fn, ms) => { const t = { fn, ms, cleared: false }; timeouts.push(t); return t; },
    clearTimeout: (t) => { if (t) t.cleared = true; },
    console,
  };
  if (visibility === 'supported') {
    sandbox.IntersectionObserver = class { constructor(cb, opts) { this.cb = cb; this.opts = opts; this.targets = []; observers.push(this); } observe(t) { this.targets.push(t); } disconnect() {} };
    sandbox.IntersectionObserverEntry = function IntersectionObserverEntry() {};
    Object.defineProperty(sandbox.IntersectionObserverEntry.prototype, 'isVisible', { get() { return true; } });
  }
  vm.runInNewContext(source, sandbox);
  const pending = () => timeouts.filter((t) => !t.cleared);
  return {
    byId, fetches, posted, observers, timeouts, intervals,
    setHistory: (h) => { current = h; },
    tick: async () => { for (const i of intervals) await i.fn(); await settle(); },
    see: async ({ isVisible, ratio }) => { for (const o of observers) await o.cb([{ isVisible, intersectionRatio: ratio, target: o.targets[0] }]); await settle(); },
    elapse: async (ms) => { for (const t of pending()) { if (ms !== undefined && t.ms !== ms) continue; t.cleared = true; await t.fn(); } await settle(); },
    pendingTimers: pending,
  };
}
const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
};
async function open(opts) {
  const page = start(opts);
  await settle();
  return page;
}
const posts = (page) => page.fetches.filter((f) => f.opts.method === 'POST');
const arm = async (page) => {
  await page.see({ isVisible: true, ratio: 1 });
  await page.elapse(1000);
};

// ---------- the page itself ----------
test('the bar is just the button: the page and the card behind it are transparent, and only a message gets a box', () => {
  const css = fs.readFileSync(path.join(ROOT, 'console', 'undo-frame.css'), 'utf8');
  const rule = (selector) => new RegExp(`(^|\\n)\\s*${selector.replace(/[.*+?^${}()|[\\]\\\\#]/g, '\\\\$&')}\\s*\\{([^}]*)\\}`).exec(css)?.[2] ?? '';
  const page = rule('html, body');
  assert.match(page, /background:\s*transparent/, 'the page behind the button shows through');
  assert.ok(!/background:\s*#fff/i.test(page), 'no white page');
  const main = rule('main');
  assert.ok(!/background/.test(main), 'no card behind the buttons');
  assert.match(main, /display:\s*inline-block/, 'it shrinks to its content, so its size can be reported');
  assert.match(rule('#uf-message, #uf-login'), /background:\s*#fff/, 'a message (Checking..., or an error) is readable on any page');
});

test('the button looks like the mock-up: deep indigo, white bold text, softly rounded, no border, a light shadow', () => {
  const css = fs.readFileSync(path.join(ROOT, 'console', 'undo-frame.css'), 'utf8').replace(/\r\n/g, '\n');
  const block = (selector) => {
    const start = css.indexOf(selector + ' {');
    if (start < 0) return '';
    return css.slice(start, css.indexOf('}', start));
  };
  const undo = block('#uf-undo');
  assert.match(undo, /background:\s*#3d0fa8/i, 'deep indigo');
  assert.match(undo, /color:\s*#fff/i, 'white text');
  const button = block('button');
  assert.match(button, /border:\s*0|border:\s*none/i, 'no outline');
  assert.match(button, /font-weight:\s*(600|700)/, 'bold text');
  assert.match(button, /border-radius:\s*(9|10|11|12)px/, 'softly rounded');
  assert.match(button, /box-shadow:\s*0 \d+px \d+px rgba\(0, 0, 0, 0?\.[12]\d*\)/, 'a light shadow, not a heavy one');
  assert.match(button, /font-size:\s*13px/, 'a compact size');
  assert.match(block('#uf-redo'), /background:\s*#fff/i, 'Redo is the quiet one next to it');
});

test('Undo and Redo are the same size: one equal-width row, and the same padding, border and shadow', () => {
  const css = fs.readFileSync(path.join(ROOT, 'console', 'undo-frame.css'), 'utf8').replace(/\r\n/g, '\n');
  const block = (selector) => {
    const start = css.indexOf(selector + ' {');
    return start < 0 ? '' : css.slice(start, css.indexOf('}', start));
  };
  const row = block('#uf-actions');
  assert.match(row, /display:\s*inline-grid/, 'a grid row that shrinks to its content');
  assert.match(row, /grid-auto-flow:\s*column/);
  assert.match(row, /grid-auto-columns:\s*1fr/, 'every button gets the width of the widest one');
  assert.ok(!/flex-wrap/.test(row), 'no wrapping that could change one button but not the other');
  const pick = (name) => (new RegExp(name + ':\\s*([^;]+);').exec(block('button') + block('#uf-undo') + block('#uf-redo')) ?? [])[1];
  // Both buttons set the same box, so their heights match too.
  for (const sel of ['#uf-undo', '#uf-redo']) {
    const b = block(sel);
    assert.ok(!/padding:/.test(b) || /padding:\s*8px 13px/.test(b), `${sel} must not use a different padding`);
    assert.ok(!/(^|[^-])width:/.test(b), `${sel} must not set its own width`);
  }
  assert.match(block('button'), /white-space:\s*nowrap/, 'the label never wraps onto two lines');
  assert.match(block('button'), /padding:\s*8px 13px/);
  assert.match(block('button'), /border:\s*0/);
  void pick;
});

test('the page is plain: no inline script or style, no iframes, and it loads nothing from outside', () => {
  assert.ok(!/<script(?![^>]*\ssrc=)[^>]*>/i.test(html), 'no inline script');
  assert.ok(!/\sstyle="/i.test(html), 'no inline style attributes');
  assert.ok(!/<iframe/i.test(html), 'it frames nothing');
  for (const m of html.matchAll(/(?:src|href)="([^"]+)"/g)) assert.ok(m[1].startsWith('/') && !m[1].startsWith('//'), `an outside address: ${m[1]}`);
  for (const id of ['uf-undo', 'uf-redo', 'uf-message', 'uf-actions', 'uf-login']) assert.match(html, new RegExp(`id="${id}"`), id);
});

// ---------- signing in ----------
test('if this browser was never signed in to the console it says how, and sends nothing', async () => {
  const page = await open({ signedIn: false });
  assert.equal(page.fetches.length, 0);
  assert.equal(page.byId('uf-login').hidden, false);
  assert.equal(page.byId('uf-undo').hidden, true);
  assert.equal(page.byId('uf-redo').hidden, true);
  assert.match(html, /npm run console/);
});

test('every request carries the console token and no credentials, and the token is never in a URL', async () => {
  const page = await open();
  assert.ok(page.fetches.length >= 1);
  for (const f of page.fetches) {
    assert.equal(f.opts.headers.Authorization, `Bearer ${KEY}`);
    assert.notEqual(f.opts.credentials, 'include');
    assert.ok(!String(f.url).includes(KEY));
  }
  assert.equal(page.fetches[0].url, '/api/versions');
});

// ---------- what it offers ----------
test('Undo is offered, and names the change it would remove; Redo is not', async () => {
  const page = await open();
  assert.equal(page.byId('uf-undo').hidden, false);
  assert.match(page.byId('uf-undo').title, /Made the heading bigger\./, 'the tooltip says what Undo removes');
  assert.equal(page.byId('uf-redo').hidden, true);
  assert.equal(page.byId('uf-login').hidden, true);
});

test('right after an undo, Redo is offered too and names what it brings back', async () => {
  const page = await open({ history: { ...VERSIONS, undoable: 2, redoable: 3 } });
  assert.equal(page.byId('uf-redo').hidden, false);
  assert.match(page.byId('uf-redo').title, /Made the heading bigger\./);
  assert.equal(page.byId('uf-undo').hidden, false);
});

test('with nothing to undo or redo, neither button is shown', async () => {
  const page = await open({ history: { current: 1, undoable: null, redoable: null, versions: [VERSIONS.versions[2]] } });
  assert.equal(page.byId('uf-undo').hidden, true);
  assert.equal(page.byId('uf-redo').hidden, true);
});

test('the offer follows the server: a later poll updates the buttons', async () => {
  const page = await open();
  page.setHistory({ ...VERSIONS, undoable: null, redoable: 3 });
  await page.tick();
  assert.equal(page.byId('uf-undo').hidden, true);
  assert.equal(page.byId('uf-redo').hidden, false);
  assert.equal(page.intervals[0].ms, 2000);
});

test('summaries from the server are shown as text only', async () => {
  const evil = '<img src=x onerror=alert(1)>';
  const page = await open({ history: { ...VERSIONS, versions: [{ ...VERSIONS.versions[0], summary: evil }, ...VERSIONS.versions.slice(1)] } });
  assert.ok(page.byId('uf-undo').title.includes(evil), 'shown verbatim, as text');
  const code = source.replace(/\/\/.*$/gm, '');
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function/.test(code));
});

// ---------- the clickjacking guard ----------
test('the buttons are off until the browser says they are fully visible, uncovered, for about a second', async () => {
  const page = await open();
  const undo = page.byId('uf-undo');
  const [o] = page.observers;
  assert.equal(page.observers.length, 1);
  assert.equal(o.opts.trackVisibility, true);
  assert.ok(o.opts.delay >= 100);
  assert.equal(o.targets[0], page.byId('uf-actions'));
  assert.equal(undo.disabled, true, 'off at the start');
  await page.see({ isVisible: true, ratio: 1 });
  assert.equal(undo.disabled, true, 'visible, but not for a second yet');
  await page.elapse(1000);
  assert.equal(undo.disabled, false);
});

test('they switch off at once when covered, hidden or only partly visible, and the wait starts over', async () => {
  const page = await open({ history: { ...VERSIONS, undoable: 2, redoable: 3 } });
  const undo = page.byId('uf-undo');
  const redo = page.byId('uf-redo');
  await arm(page);
  assert.equal(undo.disabled, false);
  assert.equal(redo.disabled, false);
  await page.see({ isVisible: false, ratio: 1 });
  assert.equal(undo.disabled, true);
  assert.equal(redo.disabled, true);
  await page.see({ isVisible: true, ratio: 0.4 });
  assert.equal(undo.disabled, true);
  await page.see({ isVisible: true, ratio: 1 });
  assert.equal(undo.disabled, true, 'a second has to pass again');
  await page.elapse(1000);
  assert.equal(undo.disabled, false);
  await page.see({ isVisible: false, ratio: 1 });
  assert.equal(page.pendingTimers().length, 0);
});

test('pressing a switched-off button sends nothing', async () => {
  const page = await open();
  await page.byId('uf-undo').click();
  await page.see({ isVisible: false, ratio: 1 });
  await page.byId('uf-undo').click();
  assert.equal(posts(page).length, 0);
});

test('without the visibility check, a button needs a second, confirming click after a short wait', async () => {
  const page = await open({ visibility: 'none' });
  const undo = page.byId('uf-undo');
  assert.equal(page.observers.length, 0);
  await undo.click();
  await settle();
  assert.equal(posts(page).length, 0, 'the first click only arms it');
  assert.match(undo.textContent, /confirm/i);
  await undo.click();
  await settle();
  assert.equal(posts(page).length, 0, 'an instant double click is not a confirmation');
  await page.elapse(1000);
  await undo.click();
  await settle();
  assert.equal(posts(page).length, 1);
  assert.equal(posts(page)[0].url, '/api/versions/undo');
});

test('without the visibility check, the confirmation expires', async () => {
  const page = await open({ visibility: 'none' });
  const undo = page.byId('uf-undo');
  await undo.click();
  await page.elapse(1000);
  const expire = page.timeouts.find((t) => t.ms >= 5000 && !t.cleared);
  assert.ok(expire);
  await expire.fn();
  await undo.click();
  await settle();
  assert.equal(posts(page).length, 0, 'it starts over as a first click');
});

// ---------- doing it ----------
test('Undo posts to /api/versions/undo with the token and JSON, then asks the page to reload', async () => {
  const page = await open();
  await arm(page);
  await page.byId('uf-undo').click();
  await settle();
  const [post] = posts(page);
  assert.equal(post.url, '/api/versions/undo');
  assert.equal(post.opts.headers.Authorization, `Bearer ${KEY}`);
  assert.equal(post.opts.headers['Content-Type'], 'application/json');
  assert.notEqual(post.opts.credentials, 'include');
  assert.match(page.byId('uf-message').textContent, /done|version 4/i);
  assert.ok(page.posted.some((p) => p.msg.evolvBar === 'reload' && p.origin === APP), 'the page around us is asked to reload');
});

test('Redo posts to /api/versions/redo and asks the page to reload', async () => {
  const page = await open({ history: { ...VERSIONS, undoable: 2, redoable: 3 }, post: { status: 200, body: { version: { id: 5, summary: 'Redid version 3.' } } } });
  await arm(page);
  await page.byId('uf-redo').click();
  await settle();
  assert.equal(posts(page)[0].url, '/api/versions/redo');
  assert.ok(page.posted.some((p) => p.msg.evolvBar === 'reload'));
});

test('while it runs both buttons are off, the user is told to wait, and a second click sends nothing', async () => {
  let release;
  const postGate = new Promise((r) => (release = r));
  const page = await open({ history: { ...VERSIONS, undoable: 2, redoable: 3 }, postGate });
  await arm(page);
  const first = page.byId('uf-undo').click();
  await settle();
  assert.equal(page.byId('uf-undo').disabled, true);
  assert.equal(page.byId('uf-redo').disabled, true);
  assert.match(page.byId('uf-message').textContent, /checking|please wait|putting/i);
  await page.byId('uf-undo').click();
  await page.byId('uf-redo').click();
  assert.equal(posts(page).length, 1);
  release();
  await first;
  await settle();
  assert.equal(posts(page).length, 1);
});

test('a refusal is shown in plain words as text, the buttons come back, and the page is not reloaded', async () => {
  const msg = 'That version did not pass the automatic checks, so your app was not changed. <b>Nothing was lost.</b>';
  const page = await open({ post: { status: 422, body: { error: { code: 'verify_failed', message: msg } } } });
  await arm(page);
  await page.byId('uf-undo').click();
  await settle();
  assert.equal(page.byId('uf-message').textContent, msg);
  assert.ok(!page.posted.some((p) => p.msg.evolvBar === 'reload'));
  await arm(page);
  assert.equal(page.byId('uf-undo').disabled, false);
});

test('"busy" from the server (a change is running) is shown plainly', async () => {
  const page = await open({ post: { status: 409, body: { error: { code: 'busy', message: 'Another change is already running. Wait for it to finish, or cancel it.' } } } });
  await arm(page);
  await page.byId('uf-undo').click();
  await settle();
  assert.match(page.byId('uf-message').textContent, /already running/);
});

// ---------- talking to the page around us ----------
test('it tells the page how tall it needs to be, only to a plain loopback page, never to "*"', async () => {
  const page = await open({ scrollHeight: 96 });
  const sizes = page.posted.filter((p) => p.msg.evolvBar === 'size');
  assert.ok(sizes.length >= 1);
  assert.equal(sizes.at(-1).msg.height, 96);
  assert.ok(Number.isInteger(sizes.at(-1).msg.height));
  for (const p of page.posted) assert.equal(p.origin, APP);
  const code = source.replace(/\/\/.*$/gm, '');
  assert.ok(!/postMessage\([^)]*['"]\*['"]/.test(code));

  const odd = await open({ ancestor: 'http://evil.example' });
  assert.deepEqual(odd.posted, [], 'a strange page around us gets nothing');
  const local = await open({ ancestor: 'http://localhost:3000' });
  assert.ok(local.posted.every((p) => p.origin === 'http://localhost:3000'));
});

test('it reports its width as well, so the frame can shrink to just the button, when the browser can measure it', async () => {
  const page = start({ scrollHeight: 48 });
  // the real browser gives the content's size; the fake page gives it through the same element
  page.byId('uf-main').offsetWidth = 150;
  page.byId('uf-main').offsetHeight = 40;
  await settle();
  await page.tick();
  const sizes = page.posted.filter((p) => p.msg.evolvBar === 'size').map((p) => p.msg);
  assert.ok(sizes.some((m) => m.width === 150 && m.height === 40), JSON.stringify(sizes));
  for (const m of sizes) assert.ok(Number.isInteger(m.height) && (m.width === undefined || Number.isInteger(m.width)));
});

test('a long message makes it ask for more room', async () => {
  const page = await open({ post: { status: 500, body: { error: { code: 'swap_failed', message: 'x'.repeat(300) } } }, scrollHeight: 140 });
  await arm(page);
  await page.byId('uf-undo').click();
  await settle();
  assert.equal(page.posted.filter((p) => p.msg.evolvBar === 'size').at(-1).msg.height, 140);
});
