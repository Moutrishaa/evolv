// The review loader runs inside the owner's app page, which is AI-written code. It must stay tiny and
// harmless: it only watches for a pending review and shows the supervisor's review page in an overlay.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { buildReviewLoader } from '../../supervisor/views/review-loader.js';

const CONSOLE = 'http://127.0.0.1:3002';
const FRAME_URL = `${CONSOLE}/review-frame.html`;
const source = buildReviewLoader({ consoleOrigin: CONSOLE });
const settle = async () => {
  for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r));
};

/** A tiny fake browser. `nested: true` plays a page inside a frame. */
function start({ pending = false, undoable = false, redoable = false, nested = false, fetchImpl } = {}) {
  const created = [];
  const intervals = [];
  const reloads = [];
  const listeners = {};
  const fetches = [];
  let isPending = pending;
  const flags = { undoable, redoable };
  const mk = (tag) => {
    const e = {
      tag, children: [], attrs: {}, style: {}, textContent: '', parent: null, listeners: {}, removed: false,
      setAttribute(k, v) { e.attrs[k] = String(v); },
      appendChild(c) { c.parent = e; e.children.push(c); return c; },
      append(...cs) { for (const c of cs) e.appendChild(c); },
      remove() { e.removed = true; if (e.parent) e.parent.children = e.parent.children.filter((x) => x !== e); },
      addEventListener(t, f) { (e.listeners[t] ??= []).push(f); },
      click() { for (const f of e.listeners.click ?? []) f({}); },
    };
    if (tag === 'iframe') e.contentWindow = { id: 'frame-window' };
    created.push(e);
    return e;
  };
  const body = mk('body');
  const documentElement = { style: {} };
  const win = {
    addEventListener(t, f) { (listeners[t] ??= []).push(f); },
    location: { reload: () => reloads.push(1) },
  };
  win.self = win;
  win.top = nested ? { other: true } : win;
  const sandbox = {
    window: win,
    document: { createElement: mk, body, documentElement, hidden: false },
    fetch: async (url, opts = {}) => {
      fetches.push({ url, opts });
      if (fetchImpl) return fetchImpl(url, opts);
      return { ok: true, status: 200, json: async () => ({ pending: isPending, ...flags }) };
    },
    setInterval: (fn, ms) => (intervals.push({ fn, ms }), intervals.length),
    clearInterval() {},
    console,
  };
  Object.assign(win, { document: sandbox.document, fetch: sandbox.fetch, setInterval: sandbox.setInterval });
  vm.runInNewContext(source, sandbox);
  const frames = () => created.filter((e) => e.tag === 'iframe');
  return {
    created, body, documentElement, fetches, reloads, intervals, frames,
    setPending: (v) => { isPending = v; },
    setFlags: (v) => Object.assign(flags, v),
    bars: () => frames().filter((f) => (f.src ?? '').endsWith('/undo-frame.html') && !f.removed),
    reviewFrames: () => frames().filter((f) => (f.src ?? '').endsWith('/review-frame.html') && f.parent && body.children.includes(f.parent)),
    poll: async () => { for (const i of intervals) await i.fn(); await settle(); },
    message: async (data, { origin = CONSOLE, source: src = frames()[0]?.contentWindow } = {}) => {
      for (const f of listeners.message ?? []) await f({ origin, source: src, data });
      await settle();
    },
  };
}

test('it does nothing at all inside a nested frame, so the live app in the review page cannot open a second overlay', async () => {
  const page = start({ pending: true, nested: true });
  await settle();
  assert.equal(page.intervals.length, 0, 'it does not even poll');
  assert.equal(page.fetches.length, 0);
  assert.equal(page.created.length, 1, 'only the fake <body> exists');
});

test('while nothing is pending it only checks, every 2 seconds, with a plain GET to the same origin', async () => {
  const page = start({ pending: false });
  await settle();
  assert.equal(page.fetches[0].url, '/_evolv/api/review-pending');
  assert.notEqual(page.fetches[0].opts.method, 'POST');
  assert.equal(page.fetches[0].opts.headers?.Authorization, undefined, 'no token anywhere');
  assert.equal(page.intervals[0].ms, 2000);
  await page.poll();
  assert.equal(page.frames().length, 0);
  assert.equal(page.body.children.length, 0, 'nothing was added to the page');
});

test('when a review is pending it adds ONE overlay holding one sandboxed iframe at exactly the review page', async () => {
  const page = start({ pending: true });
  await settle();
  const [frame] = page.frames();
  assert.ok(frame, 'an iframe was created');
  assert.equal(frame.src, FRAME_URL);
  assert.equal(frame.attrs.sandbox, 'allow-scripts allow-same-origin allow-forms');
  assert.ok(!/allow-top-navigation|allow-popups|allow-modals|allow-downloads/.test(frame.attrs.sandbox));
  assert.ok(frame.attrs.title, 'it has an accessible title');
  assert.equal(page.body.children.length, 1);
  assert.equal(page.documentElement.style.overflow, 'hidden', 'the page behind does not scroll');
  await page.poll();
  await page.poll();
  assert.equal(page.frames().length, 1, 'polling again does not add another overlay');
  assert.equal(page.body.children.length, 1);
});

test('the overlay covers the whole window and sits on top', async () => {
  const page = start({ pending: true });
  await settle();
  const overlay = page.body.children[0];
  assert.equal(overlay.style.position, 'fixed');
  assert.equal(overlay.style.zIndex, '2147483647');
  for (const side of ['top', 'left']) assert.equal(overlay.style[side], '0');
  assert.equal(overlay.style.width, '100%');
  assert.equal(overlay.style.height, '100%');
});

test('when the review is over the overlay goes away and the page scrolls again', async () => {
  const page = start({ pending: true });
  await settle();
  page.setPending(false);
  await page.poll();
  assert.equal(page.body.children.length, 0);
  assert.notEqual(page.documentElement.style.overflow, 'hidden');
  assert.deepEqual(page.reloads, [], 'no reload when it ended some other way');
  page.setPending(true);
  await page.poll();
  assert.equal(page.body.children.length, 1, 'a later review opens it again');
});

test('only a strict boolean true opens the overlay: odd answers and errors never do', async () => {
  for (const body of [{ pending: 'true' }, { pending: 1 }, { pending: null }, {}, [], 'yes', null, { pending: [true] }]) {
    const page = start({ fetchImpl: async () => ({ ok: true, status: 200, json: async () => body }) });
    await settle();
    await page.poll();
    assert.equal(page.frames().length, 0, JSON.stringify(body));
  }
  for (const fetchImpl of [
    async () => ({ ok: false, status: 500, json: async () => ({ pending: true }) }),
    async () => { throw new Error('network down'); },
    async () => ({ ok: true, status: 200, json: async () => { throw new Error('not json'); } }),
  ]) {
    const page = start({ fetchImpl });
    await settle();
    await page.poll();
    assert.equal(page.frames().length, 0);
    assert.equal(page.intervals.length, 1, 'it keeps polling');
  }
});

test('"accepted" from the review frame closes the overlay and reloads the page once', async () => {
  const page = start({ pending: true });
  await settle();
  await page.message({ evolvReview: 'accepted' });
  assert.equal(page.body.children.length, 0);
  assert.deepEqual(page.reloads, [1]);
  await page.message({ evolvReview: 'accepted' });
  assert.deepEqual(page.reloads, [1], 'a repeat does nothing');
});

test('"closed" removes the overlay without a reload; "hide" tucks it away and a button brings it back', async () => {
  const page = start({ pending: true });
  await settle();
  const overlay = page.body.children[0];
  await page.message({ evolvReview: 'hide' });
  assert.equal(overlay.style.display, 'none');
  const pill = page.created.find((e) => e.tag === 'button');
  assert.ok(pill, 'a small button to bring the review back');
  assert.ok(pill.textContent.length > 0 && /review/i.test(pill.textContent));
  assert.notEqual(pill.style.display, 'none');
  pill.click();
  assert.notEqual(overlay.style.display, 'none');
  assert.equal(pill.style.display, 'none');
  await page.message({ evolvReview: 'closed' });
  assert.equal(page.body.children.length, 0);
  assert.deepEqual(page.reloads, []);
});

test('messages from anywhere but the review frame are ignored', async () => {
  const page = start({ pending: true });
  await settle();
  const frame = page.frames()[0];
  const attempts = [
    ['another origin', { evolvReview: 'accepted' }, { origin: 'http://evil.example' }],
    ['the app origin itself', { evolvReview: 'accepted' }, { origin: 'http://127.0.0.1:3000' }],
    ['the preview', { evolvReview: 'accepted' }, { origin: 'http://127.0.0.1:3003' }],
    ['the right origin but another window', { evolvReview: 'accepted' }, { source: { id: 'some-other-window' } }],
    ['no source', { evolvReview: 'accepted' }, { source: null }],
  ];
  for (const [label, data, opts] of attempts) {
    await page.message(data, opts);
    assert.equal(page.body.children.length, 1, `${label} closed the overlay`);
    assert.deepEqual(page.reloads, [], `${label} reloaded the page`);
  }
  assert.ok(frame.contentWindow);
});

test('garbage messages from the real frame do nothing', async () => {
  const page = start({ pending: true });
  await settle();
  for (const data of [null, undefined, 'accepted', 5, [], {}, { evolvReview: 'format-disk' }, { evolvReview: { toString: () => 'accepted' } }, { evolvReview: ['accepted'] }]) {
    await page.message(data);
    assert.equal(page.body.children.length, 1, JSON.stringify(data));
  }
  assert.deepEqual(page.reloads, []);
});

test('the loader holds no secrets and has no dangerous calls', () => {
  assert.ok(source.length < 9000, `it should stay small (${source.length} bytes)`);
  const code = source.replace(/\/\/.*$/gm, '');
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function|importScripts|localStorage|sessionStorage|document\.cookie|Authorization|Bearer|XMLHttpRequest|postMessage\(/.test(code), 'a forbidden call');
  assert.ok(!source.includes('__CONSOLE_ORIGIN__'), 'the placeholder was filled in');
  assert.ok(source.includes(CONSOLE));
  assert.equal([...source.matchAll(/https?:\/\/[^'"\s)]+/g)].every((m) => m[0].startsWith(CONSOLE)), true, 'it names no other address');
});

test('buildReviewLoader refuses anything but a plain http://127.0.0.1:<port> console address', () => {
  for (const bad of ['http://evil.example', 'http://127.0.0.1', 'http://127.0.0.1:3002/', 'https://127.0.0.1:3002', "http://127.0.0.1:3002';alert(1);'", 'javascript:1', '', null, undefined, 5, 'http://localhost:3002', 'http://127.0.0.1:99999999']) {
    assert.throws(() => buildReviewLoader({ consoleOrigin: bad }), /console/i, String(bad));
  }
});

// ---------- the undo / redo bar (MVP PRD section 19) ----------
const BAR_URL = `${CONSOLE}/undo-frame.html`;
const SANDBOX = 'allow-scripts allow-same-origin allow-forms';

test('when there is something to undo it shows ONE small sandboxed bar at exactly the bar page, bottom-right', async () => {
  const page = start({ undoable: true });
  await settle();
  const [bar] = page.bars();
  assert.ok(bar, 'a bar iframe exists');
  assert.equal(bar.src, BAR_URL);
  assert.equal(bar.attrs.sandbox, SANDBOX);
  assert.ok(bar.attrs.title);
  assert.equal(bar.style.position, 'fixed');
  assert.equal(bar.style.right, '12px', 'in the bottom-right corner, like the mock-up');
  assert.equal(bar.style.bottom, '12px');
  assert.ok(!bar.style.left, 'not pinned to the left');
  assert.equal(bar.style.zIndex, '2147483646', 'one below a review overlay');
  assert.ok(parseInt(bar.style.height, 10) >= 36 && parseInt(bar.style.height, 10) <= 220);
  assert.equal(bar.style.width, '360px', 'it starts at the widest it may be, so the bar page can measure its buttons without squeezing them, then asks to shrink');
  // "just the button": the frame itself has no white card, no shadow, no rounded box
  for (const prop of ['background', 'boxShadow', 'borderRadius']) assert.ok(!bar.style[prop] || bar.style[prop] === 'transparent', `the frame must not draw a card (${prop}: ${bar.style[prop]})`);
  assert.equal(bar.style.colorScheme, 'normal', 'so the page can show through even if the app uses a dark colour scheme');
  assert.equal(bar.style.border, '0');
  assert.equal(page.reviewFrames().length, 0, 'no review overlay');
  await page.poll();
  await page.poll();
  assert.equal(page.bars().length, 1, 'polling again does not add another bar');
});

test('redo alone is enough to show the bar; neither flag removes it; only strict true counts', async () => {
  const redoOnly = start({ redoable: true });
  await settle();
  assert.equal(redoOnly.bars().length, 1);
  const page = start({ undoable: true });
  await settle();
  page.setFlags({ undoable: false, redoable: false });
  await page.poll();
  assert.equal(page.bars().length, 0);
  assert.equal(page.body.children.filter((c) => c.tag === 'iframe').length, 0, 'it was removed from the page');
  page.setFlags({ undoable: true });
  await page.poll();
  assert.equal(page.bars().length, 1, 'it comes back');
  for (const odd of ['true', 1, [true], {}, null]) {
    const p = start({ fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ pending: false, undoable: odd, redoable: odd }) }) });
    await settle();
    await p.poll();
    assert.equal(p.bars().length, 0, JSON.stringify(odd));
  }
});

test('a pending review replaces the bar: the bar is removed while the review overlay is open, and returns after', async () => {
  const page = start({ undoable: true });
  await settle();
  assert.equal(page.bars().length, 1);
  page.setPending(true);
  page.setFlags({ undoable: false, redoable: false });
  await page.poll();
  assert.equal(page.reviewFrames().length, 1);
  assert.equal(page.body.children.filter((c) => c.tag === 'iframe').length, 0, 'the bar is gone');
  // even if a server mistake still said undoable while a review is pending, the bar stays away
  page.setFlags({ undoable: true });
  await page.poll();
  assert.equal(page.body.children.some((c) => c.tag === 'iframe'), false, 'no bar during a review');
  page.setPending(false);
  await page.poll();
  assert.equal(page.reviewFrames().length, 0, 'the review overlay is gone');
  assert.equal(page.body.children.filter((c) => c.tag === 'iframe').length, 1, 'the bar returns once the review is over');
});

test('the bar can ask for a reload, and only from its own frame at the console origin', async () => {
  const page = start({ undoable: true });
  await settle();
  const barWindow = page.bars()[0].contentWindow;
  await page.message({ evolvBar: 'reload' }, { source: barWindow });
  assert.deepEqual(page.reloads, [1]);
  for (const [label, opts] of [
    ['another origin', { source: barWindow, origin: 'http://evil.example' }],
    ['the app origin', { source: barWindow, origin: 'http://127.0.0.1:3000' }],
    ['another window', { source: { id: 'other' } }],
    ['no source', { source: null }],
  ]) {
    await page.message({ evolvBar: 'reload' }, opts);
    assert.deepEqual(page.reloads, [1], `${label} caused a reload`);
  }
});

test('the bar can only ask for a height, which is clamped to 36..220 whole pixels', async () => {
  const page = start({ undoable: true });
  await settle();
  const bar = page.bars()[0];
  const src = bar.contentWindow;
  const before = bar.style.height;
  for (const [ask, want] of [[100, '100px'], [5, '36px'], [9999, '220px'], [100.7, '101px'], [36, '36px'], [220, '220px']]) {
    await page.message({ evolvBar: 'size', height: ask }, { source: src });
    assert.equal(bar.style.height, want, `asked for ${ask}`);
  }
  const settled = bar.style.height;
  for (const junk of ['100', NaN, Infinity, null, undefined, {}, [], '100px; position:absolute', -50, true]) {
    await page.message({ evolvBar: 'size', height: junk }, { source: src });
    assert.equal(bar.style.height, settled, `junk ${String(junk)} changed the height`);
  }
  await page.message({ evolvBar: 'size', height: 150 }, { source: { id: 'not-the-bar' } });
  assert.equal(bar.style.height, settled);
  assert.ok(before);
});

test('the review overlay and the bar cannot be confused: each frame is only heard for its own messages', async () => {
  const page = start({ pending: true });
  await settle();
  const reviewWindow = page.reviewFrames()[0].contentWindow;
  await page.message({ evolvBar: 'reload' }, { source: reviewWindow });
  assert.deepEqual(page.reloads, [], 'the review frame cannot use the bar protocol');

  const withBar = start({ undoable: true });
  await settle();
  await withBar.message({ evolvReview: 'accepted' }, { source: withBar.bars()[0].contentWindow });
  assert.deepEqual(withBar.reloads, [], 'the bar cannot use the review protocol');
  assert.equal(withBar.bars().length, 1);
});

test('garbage from the bar does nothing', async () => {
  const page = start({ undoable: true });
  await settle();
  const src = page.bars()[0].contentWindow;
  for (const data of [null, undefined, 'reload', 5, [], {}, { evolvBar: 'format-disk' }, { evolvBar: ['reload'] }, { evolvBar: { toString: () => 'reload' } }]) {
    await page.message(data, { source: src });
  }
  assert.deepEqual(page.reloads, []);
  assert.equal(page.bars().length, 1);
});

test('a nested frame never shows a bar either', async () => {
  const page = start({ undoable: true, nested: true });
  await settle();
  assert.equal(page.bars().length, 0);
  assert.equal(page.fetches.length, 0);
});

test('the bar can also ask for a width, clamped to 40..360 whole pixels, so it can shrink to just the button', async () => {
  const page = start({ undoable: true });
  await settle();
  const bar = page.bars()[0];
  const src = bar.contentWindow;
  for (const [ask, want] of [[160, '160px'], [5, '40px'], [9999, '360px'], [160.4, '160px'], [40, '40px'], [360, '360px']]) {
    await page.message({ evolvBar: 'size', width: ask }, { source: src });
    assert.equal(bar.style.width, want, `asked for ${ask}`);
  }
  const settled = bar.style.width;
  for (const junk of ['160', NaN, Infinity, null, undefined, {}, [], '160px; position:absolute', -20, 0, true]) {
    await page.message({ evolvBar: 'size', width: junk }, { source: src });
    assert.equal(bar.style.width, settled, `junk ${String(junk)} changed the width`);
  }
  await page.message({ evolvBar: 'size', width: 200 }, { source: { id: 'not-the-bar' } });
  assert.equal(bar.style.width, settled, 'only the bar itself is heard');
  // both at once
  await page.message({ evolvBar: 'size', width: 120, height: 44 }, { source: src });
  assert.equal(bar.style.width, '120px');
  assert.equal(bar.style.height, '44px');
});
