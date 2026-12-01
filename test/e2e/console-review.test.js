// Runs the real console/console.js against a small fake page to check the Review tab: the before/after
// slider, what is put in the iframes (only ever http://127.0.0.1:<port>/), and Accept / Reject.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { ROOT } from '../../test-fixtures/helpers/helpers.js';

const KEY = 'ef'.repeat(32);
const source = fs.readFileSync(path.join(ROOT, 'console', 'console.js'), 'utf8');
const html = fs.readFileSync(path.join(ROOT, 'console', 'index.html'), 'utf8');

const REVIEW = {
  id: 'AbCdEfGhIjKlMnOpQrStUv',
  request: 'Make the heading navy',
  summary: 'Made the heading navy.',
  files: [{ path: 'public/style.css', status: 'modified' }, { path: 'public/new.html', status: 'added' }],
  diff: '+<script>alert(1)</script>\n+h1{color:navy}',
  truncated: false,
  previewUrl: 'http://127.0.0.1:3003/',
  liveUrl: 'http://127.0.0.1:3000/',
  expiresAt: '2026-11-27T12:30:00.000Z',
};

function start({ review = REVIEW, post = { status: 200, body: { version: { id: 2, summary: 'Made the heading navy.' } } }, postGate = null } = {}) {
  const registry = {};
  const fetches = [];
  const intervals = [];
  const order = []; // what happened to the iframes, in order
  let currentReview = review;
  const mk = (tag = 'div') => {
    const e = {
      tag, children: [], listeners: {}, hidden: false, disabled: false, textContent: '', value: '50', dataset: {}, title: '', attrs: {}, style: {}, className: '',
      addEventListener(type, fn) { (e.listeners[type] ??= []).push(fn); },
      async fire(type) { for (const fn of e.listeners[type] ?? []) await fn({}); },
      click() { return e.fire('click'); },
      append(...c) { e.children.push(...c); },
      replaceChildren(...c) { e.children = c; },
      setAttribute(k, v) { e.attrs[k] = String(v); order.push(`${tag}:${k}`); },
      removeAttribute(k) { delete e.attrs[k]; },
    };
    return e;
  };
  const byId = (id) => {
    if (registry[id]) return registry[id];
    const e = (registry[id] = mk(id.startsWith('frame-') ? 'iframe' : 'div'));
    if (e.tag === 'iframe') {
      let src = '';
      Object.defineProperty(e, 'src', { get: () => src, set: (v) => { src = String(v); order.push(`${id}:src=${src}@sandbox=${e.attrs.sandbox ?? 'NONE'}`); } });
    }
    return e;
  };
  const nav = ['status', 'logs', 'history', 'review'].map((tab) => Object.assign(mk('button'), { dataset: { tab } }));
  const text = (e) => (typeof e === 'string' ? e : [e.textContent, ...e.children.map(text)].join(' '));
  const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
  const sandbox = {
    document: { getElementById: byId, querySelectorAll: (q) => (q === 'nav button' ? nav : []), createElement: mk },
    location: { hash: '', pathname: '/', search: '' },
    history: { replaceState() {} },
    localStorage: { getItem: () => KEY, setItem() {} },
    fetch: async (url, opts = {}) => {
      fetches.push({ url, opts });
      if (url === '/api/review' && !opts.method) return reply(200, { review: currentReview });
      if (opts.method === 'POST') {
        if (postGate) await postGate;
        return reply(post.status, post.body);
      }
      if (url === '/api/versions') return reply(200, { current: 1, undoable: null, redoable: null, versions: [] });
      return reply(200, { app: { state: 'running', pid: 1, port: 1, uptimeMs: 0, restarts: 0 }, version: { current: 1, count: 1 }, budget: { used: 0, total: 1 }, node: 'v', lines: [], reviewMode: true });
    },
    setInterval: (fn) => (intervals.push(fn), 0),
    console,
  };
  vm.runInNewContext(source, sandbox);
  return {
    byId, fetches, nav, text, order,
    reviewTab: nav[3], logsTab: nav[1],
    setReview: (r) => { currentReview = r; },
    tick: async () => { for (const fn of intervals) await fn(); await settle(); },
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

test('with nothing to review, the Review tab stays hidden and no iframe is loaded', async () => {
  const page = await open({ review: null });
  assert.equal(page.reviewTab.hidden, true);
  assert.equal(page.byId('tab-status').hidden, false, 'the console stays on Status');
  assert.equal(page.order.some((o) => o.includes(':src=')), false, 'no iframe was given an address');
  assert.equal(posts(page).length, 0);
  assert.ok(page.fetches.some((f) => f.url === '/api/review'), 'it does check for a review');
});

test('the review check is signed with the token and sends no credentials', async () => {
  const page = await open();
  const get = page.fetches.find((f) => f.url === '/api/review');
  assert.equal(get.opts.headers.Authorization, `Bearer ${KEY}`);
  assert.notEqual(get.opts.credentials, 'include');
});

test('when a change is waiting, the Review tab appears and opens by itself with what is changing', async () => {
  const page = await open();
  assert.equal(page.reviewTab.hidden, false);
  assert.equal(page.byId('tab-review').hidden, false);
  assert.equal(page.byId('tab-status').hidden, true);
  const all = ['review-title', 'review-request', 'review-files'].map((id) => page.text(page.byId(id))).join(' | ');
  for (const piece of ['Made the heading navy.', 'Make the heading navy', 'public/style.css', 'public/new.html']) assert.ok(all.includes(piece), `missing "${piece}" in ${all}`);
  assert.match(page.text(page.byId('review-files')), /modified/i);
  assert.match(page.text(page.byId('review-files')), /added/i);
});

test('both iframes are sandboxed BEFORE they get an address, and only get the two loopback addresses', async () => {
  const page = await open();
  const live = page.byId('frame-live');
  const next = page.byId('frame-new');
  const want = 'allow-scripts allow-same-origin allow-forms';
  assert.equal(live.attrs.sandbox, want);
  assert.equal(next.attrs.sandbox, want);
  assert.equal(live.attrs.referrerpolicy, 'no-referrer');
  assert.equal(next.attrs.referrerpolicy, 'no-referrer');
  assert.equal(live.src, 'http://127.0.0.1:3000/');
  assert.equal(next.src, 'http://127.0.0.1:3003/');
  const srcEvents = page.order.filter((o) => o.includes(':src='));
  assert.equal(srcEvents.length, 2);
  for (const e of srcEvents) assert.ok(e.endsWith(`@sandbox=${want}`), `an iframe got an address before it was sandboxed: ${e}`);
  assert.ok(!/allow-top-navigation|allow-popups|allow-modals|allow-downloads/.test(want));
});

test('the page HTML itself has sandboxed, titled iframes with no address', () => {
  assert.match(html, /<iframe[^>]*id="frame-live"[^>]*sandbox="allow-scripts allow-same-origin allow-forms"/);
  assert.match(html, /<iframe[^>]*id="frame-new"[^>]*sandbox="allow-scripts allow-same-origin allow-forms"/);
  assert.equal([...html.matchAll(/<iframe\b[^>]*>/g)].some((m) => /\ssrc=/.test(m[0])), false, 'no iframe has a built-in address');
  assert.equal([...html.matchAll(/<iframe\b[^>]*>/g)].every((m) => /\stitle="[^"]+"/.test(m[0])), true, 'every iframe has a title');
  assert.ok(!/<script[^>]*src="https?:/i.test(html), 'no outside scripts');
});

for (const bad of [
  'http://evil.example/', 'https://127.0.0.1:3003/', 'http://localhost:3003/', 'http://127.0.0.1:3003', 'http://127.0.0.1:3003/x',
  'http://127.0.0.1:3003/../', 'javascript:alert(1)', 'data:text/html,<script>alert(1)</script>', '//evil.example/', 'http://127.0.0.1:99999999/',
  'http://user@127.0.0.1:3003/', 'http://127.0.0.1.evil.example:3003/', '', null, 5,
]) {
  test(`an unsafe preview address is never loaded, and Accept is switched off: ${String(bad).slice(0, 40)}`, async () => {
    const page = await open({ review: { ...REVIEW, previewUrl: bad } });
    assert.equal(page.byId('frame-new').src ?? '', '', 'the preview iframe got nothing');
    assert.equal(page.order.some((o) => o.startsWith('frame-new:src=')), false);
    assert.equal(page.byId('review-accept').disabled, true, 'you cannot accept what you cannot see');
    assert.equal(page.byId('review-reject').disabled, false, 'you can always reject');
    assert.match(page.byId('review-message').textContent, /preview|address/i);
  });
}

test('an unsafe live address is not loaded either', async () => {
  const page = await open({ review: { ...REVIEW, liveUrl: 'http://evil.example/' } });
  assert.equal(page.order.some((o) => o.startsWith('frame-live:src=')), false);
  assert.equal(page.byId('review-accept').disabled, true);
});

test('the slider starts in the middle and moves the divider and the clipping of the "after" side', async () => {
  const page = await open();
  const range = page.byId('compare-range');
  const after = page.byId('frame-new');
  const divider = page.byId('compare-divider');
  assert.equal(after.style.clipPath, 'inset(0 0 0 50%)');
  assert.equal(divider.style.left, '50%');
  for (const [value, pct] of [['20', 20], ['0', 0], ['100', 100], ['73.4', 73.4]]) {
    range.value = value;
    await range.fire('input');
    assert.equal(after.style.clipPath, `inset(0 0 0 ${pct}%)`, `value ${value}`);
    assert.equal(divider.style.left, `${pct}%`);
  }
  for (const [value, pct] of [['-5', 0], ['150', 100]]) {
    range.value = value;
    await range.fire('input');
    assert.equal(after.style.clipPath, `inset(0 0 0 ${pct}%)`, `clamped ${value}`);
  }
  range.value = 'abc';
  await range.fire('input');
  assert.equal(after.style.clipPath, 'inset(0 0 0 50%)', 'nonsense falls back to the middle');
});

test('the slider only ever puts a plain number into the style, whatever the input says', async () => {
  const page = await open();
  const range = page.byId('compare-range');
  for (const evil of ['50%); background:url(http://evil', '1e3', '0x10', '5;display:none', '  ']) {
    range.value = evil;
    await range.fire('input');
    assert.match(page.byId('frame-new').style.clipPath, /^inset\(0 0 0 \d+(\.\d+)?%\)$/, evil);
  }
});

test('the diff is shown as text, never as markup, with a note when it is cut short', async () => {
  const page = await open({ review: { ...REVIEW, truncated: true } });
  assert.equal(page.byId('review-diff').textContent, REVIEW.diff);
  assert.match(page.byId('review-diff-note').textContent, /only the first part/i);
  assert.equal(page.byId('review-diff-note').hidden, false);
  const plain = await open();
  assert.equal(plain.byId('review-diff-note').hidden, true);
  const code = source.replace(/\/\/.*$/gm, '');
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(code));
});

test('Accept posts to /api/review/accept with the token and JSON, then shows the new version', async () => {
  const page = await open();
  await page.byId('review-accept').click();
  await settle();
  const [post] = posts(page);
  assert.equal(post.url, '/api/review/accept');
  assert.equal(post.opts.headers.Authorization, `Bearer ${KEY}`);
  assert.equal(post.opts.headers['Content-Type'], 'application/json');
  assert.notEqual(post.opts.credentials, 'include');
  assert.ok(!String(post.url).includes(KEY));
  assert.match(page.byId('review-message').textContent, /version 2/i);
});

test('Reject posts to /api/review/reject', async () => {
  const page = await open({ post: { status: 200, body: { rejected: true } } });
  await page.byId('review-reject').click();
  await settle();
  assert.equal(posts(page)[0].url, '/api/review/reject');
  assert.match(page.byId('review-message').textContent, /rejected|discarded/i);
});

test('both buttons are off while a decision is being carried out, and a second click sends nothing', async () => {
  let release;
  const postGate = new Promise((r) => (release = r));
  const page = await open({ postGate });
  const accept = page.byId('review-accept');
  const reject = page.byId('review-reject');
  const first = accept.click();
  await settle();
  assert.equal(accept.disabled, true);
  assert.equal(reject.disabled, true);
  assert.match(page.byId('review-message').textContent, /putting|checking|please wait|working/i);
  await accept.click();
  await reject.click();
  assert.equal(posts(page).length, 1, 'only the first click was sent');
  release();
  await first;
  await settle();
  assert.equal(posts(page).length, 1);
});

test('a refusal from the server is shown in plain words as text, and the buttons come back', async () => {
  const msg = 'Your app changed while this change was being prepared, so the new version was not applied. <b>Nothing was lost.</b>';
  const page = await open({ post: { status: 500, body: { error: { code: 'swap_failed', message: msg } } } });
  await page.byId('review-accept').click();
  await settle();
  assert.equal(page.byId('review-message').textContent, msg);
  assert.equal(page.byId('review-reject').disabled, false);
});

test('when the review is gone, the tab hides, the iframes are emptied and the console goes back to Status', async () => {
  const page = await open();
  assert.equal(page.byId('tab-review').hidden, false);
  page.setReview(null);
  await page.tick();
  assert.equal(page.reviewTab.hidden, true);
  assert.equal(page.byId('tab-review').hidden, true);
  assert.equal(page.byId('tab-status').hidden, false);
  assert.equal(page.byId('frame-live').src, 'about:blank', 'the old preview is no longer running in the page');
  assert.equal(page.byId('frame-new').src, 'about:blank');
});

test('it opens the Review tab once per change: leaving it is respected, a new change opens it again', async () => {
  const page = await open();
  assert.equal(page.byId('tab-review').hidden, false);
  await page.logsTab.click(); // the owner goes to Logs
  await settle();
  assert.equal(page.byId('tab-logs').hidden, false);
  await page.tick();
  assert.equal(page.byId('tab-logs').hidden, false, 'a poll does not drag them back');
  assert.equal(page.reviewTab.hidden, false, 'the tab is still there to return to');

  page.setReview(null);
  await page.tick();
  page.setReview({ ...REVIEW, id: 'ZyXwVuTsRqPoNmLkJiHgFe' });
  await page.tick();
  assert.equal(page.byId('tab-review').hidden, false, 'a new change opens the tab again');
});

test('the same review is not reloaded on every poll, so the preview is not reset while it is being looked at', async () => {
  const page = await open();
  const before = page.order.filter((o) => o.includes(':src=')).length;
  await page.tick();
  await page.tick();
  assert.equal(page.order.filter((o) => o.includes(':src=')).length, before);
});

test('Status shows whether review mode is on', async () => {
  const page = await open({ review: null });
  const rows = page.byId('status-list').children.map((c) => c.textContent);
  assert.ok(rows.includes('Review mode'), rows.join(','));
  const i = rows.indexOf('Review mode');
  assert.match(rows[i + 1], /on/i);
});
