// The review page (console/review-frame.html + review-frame.js), shown inside the owner's app page.
// It holds the whole decision UI, so the AI-written app page contains none of it. These tests run the real
// script against a fake browser.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { ROOT } from '../../test-fixtures/helpers/helpers.js';

const KEY = '9a'.repeat(32);
const source = fs.readFileSync(path.join(ROOT, 'console', 'review-frame.js'), 'utf8');
const html = fs.readFileSync(path.join(ROOT, 'console', 'review-frame.html'), 'utf8');
const SANDBOX = 'allow-scripts allow-same-origin allow-forms';
const APP = 'http://127.0.0.1:3000';

const REVIEW = {
  id: 'AbCdEfGhIjKlMnOpQrStUv',
  request: 'Make the heading navy',
  summary: 'Made the heading navy.',
  files: [{ path: 'public/style.css', status: 'modified' }, { path: 'public/new.html', status: 'added' }],
  diff: '+<script>alert(1)</script>\n+h1{color:navy}',
  truncated: false,
  previewUrl: 'http://127.0.0.1:3003/',
  liveUrl: `${APP}/`,
  expiresAt: '2026-11-27T12:30:00.000Z',
};

/**
 * visibility: 'supported' (IntersectionObserver v2 exists) or 'none' (an older browser).
 * ancestor: what the browser says is the page around us.
 */
function start({ review = REVIEW, signedIn = true, visibility = 'supported', ancestor = APP, post = { status: 200, body: { version: { id: 2, summary: 'Made the heading navy.' } } }, postGate = null } = {}) {
  const registry = {};
  const fetches = [];
  const intervals = [];
  const timeouts = [];
  const posted = [];
  const order = [];
  const observers = [];
  let current = review;
  const mk = (tag = 'div') => {
    const e = {
      tag, children: [], listeners: {}, hidden: false, disabled: false, textContent: '', value: '50', dataset: {}, title: '', attrs: {}, style: {}, className: '',
      addEventListener(type, fn) { (e.listeners[type] ??= []).push(fn); },
      async fire(type) { for (const fn of e.listeners[type] ?? []) await fn({}); },
      click() { return e.fire('click'); },
      append(...c) { e.children.push(...c); },
      replaceChildren(...c) { e.children = c; },
      setAttribute(k, v) { e.attrs[k] = String(v); order.push(`${id_(e)}:${k}`); },
    };
    return e;
  };
  const id_ = (e) => e.dataset.id || e.tag;
  const byId = (id) => {
    if (registry[id]) return registry[id];
    const e = (registry[id] = mk(id.startsWith('frame-') ? 'iframe' : 'div'));
    e.dataset.id = id;
    if (e.tag === 'iframe') {
      let src = '';
      Object.defineProperty(e, 'src', { get: () => src, set: (v) => { src = String(v); order.push(`${id}:src=${src}@sandbox=${e.attrs.sandbox ?? 'NONE'}`); } });
    }
    return e;
  };
  const text = (e) => (typeof e === 'string' ? e : [e.textContent, ...e.children.map(text)].join(' '));
  const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
  const sandbox = {
    document: { getElementById: byId, createElement: mk, referrer: '' },
    window: { parent: { postMessage: (msg, origin) => posted.push({ msg, origin }) } },
    location: { ancestorOrigins: ancestor ? [ancestor] : undefined },
    localStorage: { getItem: () => (signedIn ? KEY : null), setItem() {} },
    fetch: async (url, opts = {}) => {
      fetches.push({ url, opts });
      if (url === '/api/review' && !opts.method) return reply(200, { review: current });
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
    byId, fetches, posted, order, observers, timeouts, intervals, text,
    setReview: (r) => { current = r; },
    tick: async () => { for (const i of intervals) await i.fn(); await settle(); },
    /** Reports what the browser says about the buttons. */
    see: async ({ isVisible, ratio }) => { for (const o of observers) await o.cb([{ isVisible, intersectionRatio: ratio, target: o.targets[0] }]); await settle(); },
    /** Lets the one-second wait pass. */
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
/** The buttons become usable only after the browser says they are fully visible, and a second passes. */
async function arm(page) {
  await page.see({ isVisible: true, ratio: 1 });
  await page.elapse();
}

// ---------- the page itself ----------
test('the page has sandboxed, titled iframes with no built-in address, and loads nothing from outside', () => {
  const frames = [...html.matchAll(/<iframe\b[^>]*>/g)].map((m) => m[0]);
  assert.equal(frames.length, 2);
  for (const f of frames) {
    assert.match(f, new RegExp(`sandbox="${SANDBOX}"`));
    assert.match(f, /\stitle="[^"]+"/);
    assert.ok(!/\ssrc=/.test(f), `no built-in address: ${f}`);
  }
  for (const m of html.matchAll(/(?:src|href)="([^"]+)"/g)) assert.ok(m[1].startsWith('/') && !m[1].startsWith('//'), `an outside address: ${m[1]}`);
  assert.ok(!/<script(?![^>]*\ssrc=)[^>]*>/i.test(html), 'no inline script (the page policy only allows its own files)');
  assert.ok(!/\sstyle="/i.test(html), 'no inline style attributes (the page policy only allows its own files)');
});

// ---------- signing in ----------
test('if this browser was never signed in to the console, it says how, and shows and sends nothing', async () => {
  const page = await open({ signedIn: false });
  assert.equal(page.fetches.length, 0, 'no request without a token');
  assert.equal(page.byId('rf-login').hidden, false);
  assert.match(html, /npm run console/, 'the help text is in the page itself');
  assert.equal(page.byId('rf-main').hidden, true);
  assert.equal(page.order.some((o) => o.includes(':src=')), false);
});

test('every request carries the console token and no credentials, and the token is never in a URL', async () => {
  const page = await open();
  for (const f of page.fetches) {
    assert.equal(f.opts.headers.Authorization, `Bearer ${KEY}`);
    assert.notEqual(f.opts.credentials, 'include');
    assert.ok(!String(f.url).includes(KEY));
  }
  assert.equal(page.fetches[0].url, '/api/review');
});

// ---------- what it shows ----------
test('it shows what is changing, the files, and the diff as text', async () => {
  const page = await open({ review: { ...REVIEW, truncated: true } });
  const all = ['rf-title', 'rf-request', 'rf-files'].map((id) => page.text(page.byId(id))).join(' | ');
  for (const piece of ['Made the heading navy.', 'Make the heading navy', 'public/style.css', 'public/new.html']) assert.ok(all.includes(piece), `missing "${piece}"`);
  assert.equal(page.byId('rf-diff').textContent, REVIEW.diff);
  assert.equal(page.byId('rf-diff-note').hidden, false);
  assert.equal(page.byId('rf-main').hidden, false);
  const code = source.replace(/\/\/.*$/gm, '');
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function/.test(code));
});

test('both iframes are sandboxed BEFORE they get an address, and only get the two loopback addresses', async () => {
  const page = await open();
  assert.equal(page.byId('frame-live').src, `${APP}/`);
  assert.equal(page.byId('frame-new').src, 'http://127.0.0.1:3003/');
  const srcEvents = page.order.filter((o) => o.includes(':src='));
  assert.equal(srcEvents.length, 2);
  for (const e of srcEvents) assert.ok(e.endsWith(`@sandbox=${SANDBOX}`), e);
  assert.equal(page.byId('frame-live').attrs.referrerpolicy, 'no-referrer');
});

for (const bad of ['http://evil.example/', 'https://127.0.0.1:3003/', 'http://localhost:3003/', 'http://127.0.0.1:3003/x', 'javascript:alert(1)', 'data:text/html,hi', '//evil/', 'http://user@127.0.0.1:3003/', '', null, 5]) {
  test(`an unsafe preview address is never loaded, and Accept can never be switched on: ${String(bad).slice(0, 36)}`, async () => {
    const page = await open({ review: { ...REVIEW, previewUrl: bad } });
    assert.equal(page.order.some((o) => o.startsWith('frame-new:src=')), false);
    await arm(page);
    assert.equal(page.byId('rf-accept').disabled, true, 'you cannot accept what you cannot see');
    assert.equal(page.byId('rf-reject').disabled, false);
    assert.match(page.byId('rf-message').textContent, /preview|address/i);
  });
}

test('the slider moves the divider and the clip of the "after" side, clamped to 0..100, numbers only', async () => {
  const page = await open();
  const range = page.byId('compare-range');
  const after = page.byId('frame-new');
  assert.equal(after.style.clipPath, 'inset(0 0 0 50%)');
  for (const [value, pct] of [['20', 20], ['0', 0], ['100', 100], ['-5', 0], ['150', 100], ['abc', 50], ['50%); background:url(http://evil', 50]]) {
    range.value = value;
    await range.fire('input');
    assert.equal(after.style.clipPath, `inset(0 0 0 ${pct}%)`, `value ${value}`);
    assert.equal(page.byId('compare-divider').style.left, `${pct}%`);
  }
});

// ---------- the clickjacking guard ----------
test('Accept is off until the browser says the buttons are fully visible, uncovered, for about a second', async () => {
  const page = await open();
  const accept = page.byId('rf-accept');
  assert.equal(page.observers.length, 1, 'the buttons are watched');
  const [o] = page.observers;
  assert.equal(o.opts.trackVisibility, true);
  assert.ok(o.opts.delay >= 100, 'v2 needs a delay of at least 100 ms');
  assert.ok([].concat(o.opts.threshold).includes(1));
  assert.equal(o.targets[0], page.byId('rf-actions'));
  assert.equal(accept.disabled, true, 'off at the start');

  await page.see({ isVisible: true, ratio: 1 });
  assert.equal(accept.disabled, true, 'visible, but not for a second yet');
  assert.equal(page.pendingTimers().length, 1);
  await page.elapse();
  assert.equal(accept.disabled, false, 'now it can be pressed');
});

test('Accept switches off at once if the buttons are covered, hidden, or only partly visible, and the wait starts over', async () => {
  const page = await open();
  const accept = page.byId('rf-accept');
  await arm(page);
  assert.equal(accept.disabled, false);
  await page.see({ isVisible: false, ratio: 1 }); // something is floating over them
  assert.equal(accept.disabled, true, 'covered');
  await page.see({ isVisible: true, ratio: 0.5 });
  assert.equal(accept.disabled, true, 'half out of view');
  await page.see({ isVisible: true, ratio: 1 });
  assert.equal(accept.disabled, true, 'visible again, but the second has to pass again');
  await page.elapse();
  assert.equal(accept.disabled, false);
  await page.see({ isVisible: true, ratio: 1 });
  await page.see({ isVisible: false, ratio: 1 });
  assert.equal(page.pendingTimers().length, 0, 'covering them cancels the wait');
});

test('pressing Accept while it is switched off sends nothing', async () => {
  const page = await open();
  await page.byId('rf-accept').click(); // never armed
  await page.see({ isVisible: false, ratio: 1 });
  await page.byId('rf-accept').click();
  assert.equal(posts(page).length, 0);
});

test('Reject is never held back by the visibility guard: it is the safe choice', async () => {
  const page = await open({ post: { status: 200, body: { rejected: true } } });
  await page.see({ isVisible: false, ratio: 0 });
  assert.equal(page.byId('rf-reject').disabled, false);
  await page.byId('rf-reject').click();
  await settle();
  assert.equal(posts(page)[0].url, '/api/review/reject');
});

test('in a browser without that visibility check, Accept needs a second, confirming click after a short wait', async () => {
  const page = await open({ visibility: 'none' });
  const accept = page.byId('rf-accept');
  assert.equal(page.observers.length, 0);
  await accept.click(); // first click only arms it
  await settle();
  assert.equal(posts(page).length, 0);
  assert.match(accept.textContent, /confirm/i, 'the button now asks for confirmation');
  await accept.click(); // too soon: the wait has not passed
  await settle();
  assert.equal(posts(page).length, 0, 'an instant double click is not a confirmation');
  await page.elapse(1000);
  await accept.click();
  await settle();
  assert.equal(posts(page).length, 1);
  assert.equal(posts(page)[0].url, '/api/review/accept');
});

test('without the visibility check, the confirmation expires if it is not used', async () => {
  const page = await open({ visibility: 'none' });
  const accept = page.byId('rf-accept');
  await accept.click();
  await page.elapse(1000); // the short wait passes
  const expire = page.timeouts.find((t) => t.ms >= 5000 && !t.cleared);
  assert.ok(expire, 'the confirmation is only valid for a few seconds');
  await expire.fn();
  await accept.click(); // starts over: this is a first click again
  await settle();
  assert.equal(posts(page).length, 0);
});

// ---------- deciding ----------
test('Accept posts to /api/review/accept, then tells the page around it so it can reload', async () => {
  const page = await open();
  await arm(page);
  await page.byId('rf-accept').click();
  await settle();
  const [post] = posts(page);
  assert.equal(post.url, '/api/review/accept');
  assert.equal(post.opts.headers['Content-Type'], 'application/json');
  assert.match(page.byId('rf-message').textContent, /version 2/i);
  assert.deepEqual(page.posted.map((p) => JSON.parse(JSON.stringify(p.msg))), [{ evolvReview: 'accepted' }]);
  assert.equal(page.posted[0].origin, APP, 'sent only to the page that is around us');
});

test('Reject posts to /api/review/reject and tells the page around it to close the overlay', async () => {
  const page = await open({ post: { status: 200, body: { rejected: true } } });
  await page.byId('rf-reject').click();
  await settle();
  assert.equal(posts(page)[0].url, '/api/review/reject');
  assert.deepEqual(page.posted.map((p) => JSON.parse(JSON.stringify(p.msg))), [{ evolvReview: 'closed' }]);
  assert.match(page.byId('rf-message').textContent, /rejected|discarded/i);
});

test('while a decision is carried out both buttons are off and a second click sends nothing', async () => {
  let release;
  const postGate = new Promise((r) => (release = r));
  const page = await open({ postGate });
  await arm(page);
  const first = page.byId('rf-accept').click();
  await settle();
  assert.equal(page.byId('rf-accept').disabled, true);
  assert.equal(page.byId('rf-reject').disabled, true);
  assert.match(page.byId('rf-message').textContent, /putting|checking|please wait/i);
  await page.byId('rf-accept').click();
  await page.byId('rf-reject').click();
  assert.equal(posts(page).length, 1);
  release();
  await first;
  await settle();
  assert.equal(posts(page).length, 1);
});

test('a refusal is shown in plain words as text, nothing is sent to the page around us, and the buttons come back', async () => {
  const msg = 'Your app changed while this change was being prepared. <b>Nothing was lost.</b>';
  const page = await open({ post: { status: 500, body: { error: { code: 'swap_failed', message: msg } } } });
  await arm(page);
  await page.byId('rf-accept').click();
  await settle();
  assert.equal(page.byId('rf-message').textContent, msg);
  assert.deepEqual(page.posted, []);
  assert.equal(page.byId('rf-reject').disabled, false);
});

test('"Decide later" asks the page around us to tuck the overlay away; it decides nothing', async () => {
  const page = await open();
  await page.byId('rf-hide').click();
  assert.deepEqual(page.posted.map((p) => JSON.parse(JSON.stringify(p.msg))), [{ evolvReview: 'hide' }]);
  assert.equal(posts(page).length, 0);
});

// ---------- talking to the page around us ----------
test('messages go only to a plain http://127.0.0.1:<port> or http://localhost:<port>, never to "*"', async () => {
  for (const ancestor of [APP, 'http://localhost:3000']) {
    const page = await open({ ancestor, post: { status: 200, body: { rejected: true } } });
    await page.byId('rf-hide').click();
    await page.byId('rf-reject').click();
    await settle();
    assert.ok(page.posted.length >= 1);
    for (const p of page.posted) assert.equal(p.origin, ancestor);
  }
  const code = source.replace(/\/\/.*$/gm, '');
  assert.ok(!/postMessage\([^)]*['"]\*['"]/.test(code), 'never a wildcard target');
});

test('with no ancestor information it falls back to the live address, and a strange ancestor gets nothing', async () => {
  const fallback = await open({ ancestor: null, post: { status: 200, body: { rejected: true } } });
  await fallback.byId('rf-reject').click();
  await settle();
  assert.ok(fallback.posted.length >= 1);
  assert.ok(fallback.posted.every((p) => p.origin === APP || p.origin === 'http://localhost:3000'));

  const odd = await open({ ancestor: 'http://evil.example', post: { status: 200, body: { rejected: true } } });
  await odd.byId('rf-reject').click();
  await settle();
  assert.ok(odd.posted.every((p) => p.origin !== 'http://evil.example' && p.origin !== '*'), 'never posted to an outside page');
});

// ---------- following the review ----------
test('when the review is over it says so and closes the overlay, once', async () => {
  const page = await open();
  assert.equal(page.posted.length, 0);
  page.setReview(null);
  await page.tick();
  await page.tick();
  assert.deepEqual(page.posted.map((p) => JSON.parse(JSON.stringify(p.msg))), [{ evolvReview: 'closed' }], 'only once');
  assert.match(page.byId('rf-message').textContent + page.byId('rf-idle').textContent, /nothing|over|finished|no longer/i);
  assert.equal(page.byId('frame-new').src, 'about:blank', 'the old preview stops running');
});

test('the same review is not reloaded on every poll, so the preview is not reset while it is being looked at', async () => {
  const page = await open();
  const before = page.order.filter((o) => o.includes(':src=')).length;
  await page.tick();
  await page.tick();
  assert.equal(page.order.filter((o) => o.includes(':src=')).length, before);
});

test('it polls the review every 2 seconds', async () => {
  const page = start();
  await settle();
  assert.ok(page.fetches.length >= 1);
  assert.equal(page.intervals.length, 1);
  assert.equal(page.intervals[0].ms, 2000);
});
