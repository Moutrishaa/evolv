// Runs the real console/console.js against a small fake page to check the History tab:
// what it shows, which buttons are enabled, and exactly what each button sends.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { ROOT } from '../../test-fixtures/helpers/helpers.js';

const KEY = 'cd'.repeat(32);
const source = fs.readFileSync(path.join(ROOT, 'console', 'console.js'), 'utf8');

const VERSIONS = {
  current: 3,
  undoable: 3,
  redoable: null,
  versions: [
    { id: 3, time: '2026-11-27T10:03:00+00:00', summary: 'Made the heading bigger.', request: 'Make the heading bigger', files: [{ path: 'public/style.css', status: 'modified' }], tokens: 1200 },
    { id: 2, time: '2026-11-27T10:02:00+00:00', summary: 'Undid version 1: Made it navy.', request: 'Undo version 1', files: [], tokens: 0, kind: 'undo', source: 1 },
    { id: 1, time: '2026-11-27T10:00:00+00:00', summary: 'Initial seed app' },
  ],
};

/** A tiny fake page: elements by id, children tracking, click handlers, and a routable fetch. */
function start({ history = VERSIONS, diff = { id: 2, diff: '+<script>alert(1)</script>', files: [], truncated: false }, post = { status: 200, body: { version: { id: 4 } } }, postGate = null } = {}) {
  const registry = {};
  const fetches = [];
  const mk = (tag = 'div') => {
    const e = {
      tag, children: [], listeners: {}, hidden: false, disabled: false, textContent: '', dataset: {}, title: '', attrs: {}, scrollTop: 0, clientHeight: 0, scrollHeight: 0,
      addEventListener(type, fn) { (e.listeners[type] ??= []).push(fn); },
      async click() { for (const fn of e.listeners.click ?? []) await fn({}); },
      append(...c) { e.children.push(...c); },
      replaceChildren(...c) { e.children = c; },
      setAttribute(k, v) { e.attrs[k] = v; },
    };
    return e;
  };
  const byId = (id) => (registry[id] ??= mk());
  const nav = ['status', 'logs', 'history'].map((tab) => Object.assign(mk('button'), { dataset: { tab } }));
  const text = (e) => (typeof e === 'string' ? e : [e.textContent, ...e.children.map(text)].join(' '));
  const all = (e, out = []) => (typeof e === 'string' ? out : (out.push(e), e.children.forEach((c) => all(c, out)), out));

  const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
  const sandbox = {
    document: { getElementById: byId, querySelectorAll: (q) => (q === 'nav button' ? nav : []), createElement: mk },
    location: { hash: '', pathname: '/', search: '' },
    history: { replaceState() {} },
    localStorage: { getItem: () => KEY, setItem() {} },
    fetch: async (url, opts = {}) => {
      fetches.push({ url, opts });
      if (url === '/api/versions' && !opts.method) return reply(200, history);
      if (/^\/api\/versions\/\d+\/diff$/.test(url)) return reply(200, diff);
      if (opts.method === 'POST') {
        if (postGate) await postGate;
        return reply(post.status, post.body);
      }
      return reply(200, { app: { state: 'running', pid: 1, port: 1, uptimeMs: 0, restarts: 0 }, version: { current: 3, count: 3 }, budget: { used: 0, total: 1 }, node: 'v', lines: [] });
    },
    setInterval: () => 0,
    console,
  };
  vm.runInNewContext(source, sandbox);
  return { byId, fetches, nav, text, all, historyTab: nav[2] };
}
const settle = async () => {
  for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r));
};
async function openHistory(opts) {
  const page = start(opts);
  await settle();
  await page.historyTab.click();
  await settle();
  return page;
}
const buttons = (page) => page.all(page.byId('history-list')).filter((e) => e.tag === 'button');
const buttonNamed = (page, re) => buttons(page).find((b) => re.test(b.textContent));

test('the History tab loads the versions with the token and lists each one, newest first', async () => {
  const page = await openHistory();
  const get = page.fetches.find((f) => f.url === '/api/versions');
  assert.ok(get, 'it asked for the versions');
  assert.equal(get.opts.headers.Authorization, `Bearer ${KEY}`);
  assert.notEqual(get.opts.credentials, 'include');
  const text = page.text(page.byId('history-list'));
  for (const piece of ['Made the heading bigger.', 'Undid version 1: Made it navy.', 'Initial seed app', 'v3', 'v2', 'v1']) assert.ok(text.includes(piece), `missing "${piece}" in: ${text}`);
  assert.ok(text.indexOf('v3') < text.indexOf('v2') && text.indexOf('v2') < text.indexOf('v1'), 'newest first');
  assert.equal(page.byId('tab-history').hidden, false);
  assert.equal(page.byId('tab-status').hidden, true);
});

test('Undo is enabled and names the version it removes; Redo is disabled when there is nothing to redo', async () => {
  const page = await openHistory();
  const undo = page.byId('history-undo');
  const redo = page.byId('history-redo');
  assert.equal(undo.disabled, false);
  assert.match(undo.title, /removes the change made in version 3/i, 'it says which version it removes');
  assert.equal(redo.disabled, true);
});

test('Undo and Redo are both disabled on a fresh first version, and Redo is enabled after an undo', async () => {
  const fresh = await openHistory({ history: { current: 1, undoable: null, redoable: null, versions: [VERSIONS.versions[2]] } });
  assert.equal(fresh.byId('history-undo').disabled, true);
  assert.equal(fresh.byId('history-redo').disabled, true);
  const afterUndo = await openHistory({ history: { ...VERSIONS, undoable: 1, redoable: 3 } });
  assert.equal(afterUndo.byId('history-redo').disabled, false);
  assert.match(afterUndo.byId('history-redo').title + afterUndo.byId('history-redo').textContent, /3/);
});

test('clicking Undo posts to /api/versions/undo with the token and JSON, then reloads History', async () => {
  const page = await openHistory();
  const before = page.fetches.length;
  await page.byId('history-undo').click();
  await settle();
  const post = page.fetches.find((f) => f.opts.method === 'POST');
  assert.equal(post.url, '/api/versions/undo');
  assert.equal(post.opts.headers.Authorization, `Bearer ${KEY}`);
  assert.equal(post.opts.headers['Content-Type'], 'application/json');
  assert.notEqual(post.opts.credentials, 'include');
  assert.ok(!String(post.url).includes(KEY));
  assert.ok(page.fetches.length > before + 1, 'it reloaded the list afterwards');
  assert.match(page.byId('history-message').textContent, /undo|version/i);
});

test('clicking Redo posts to /api/versions/redo', async () => {
  const page = await openHistory({ history: { ...VERSIONS, undoable: 1, redoable: 3 } });
  await page.byId('history-redo').click();
  await settle();
  assert.equal(page.fetches.find((f) => f.opts.method === 'POST').url, '/api/versions/redo');
});

test('Restore is offered on every version except the current one, and posts to that version', async () => {
  const page = await openHistory();
  const restores = buttons(page).filter((b) => /restore/i.test(b.textContent));
  assert.equal(restores.length, 3);
  assert.deepEqual(restores.map((b) => b.disabled), [true, false, false], 'the current version cannot be restored');
  await restores[2].click();
  await settle();
  assert.equal(page.fetches.find((f) => f.opts.method === 'POST').url, '/api/versions/1/restore');
});

test('a refusal from the server is shown in plain words, as text', async () => {
  const msg = 'That version did not pass the automatic checks, so your app was not changed. <b>no recovery link</b>';
  const page = await openHistory({ post: { status: 422, body: { error: { code: 'verify_failed', message: msg } } } });
  await page.byId('history-undo').click();
  await settle();
  assert.equal(page.byId('history-message').textContent, msg, 'shown verbatim as text, never as markup');
  assert.equal(page.byId('history-undo').disabled, false, 'buttons come back so the user can try something else');
});

test('buttons are disabled while an operation is running, so it cannot be sent twice', async () => {
  let release;
  const postGate = new Promise((r) => (release = r));
  const page = await openHistory({ postGate });
  const undo = page.byId('history-undo');
  const redo = page.byId('history-redo');
  const first = undo.click(); // the POST is now waiting on the gate
  await settle();
  assert.equal(undo.disabled, true, 'Undo is disabled while it runs');
  assert.equal(redo.disabled, true, 'so is Redo');
  assert.ok(buttons(page).every((b) => b.disabled), 'and every Restore / Show changes button');
  assert.match(page.byId('history-message').textContent, /checking|working|please wait/i, 'the user is told it is working');
  await undo.click(); // a second click while busy
  assert.equal(page.fetches.filter((f) => f.opts.method === 'POST').length, 1, 'a second click sends nothing');
  release();
  await first;
  await settle();
  assert.equal(page.fetches.filter((f) => f.opts.method === 'POST').length, 1);
});

test('Show changes loads the diff and writes it as text, never as markup', async () => {
  const page = await openHistory();
  const show = buttons(page).filter((b) => /changes|diff/i.test(b.textContent));
  assert.ok(show.length >= 3, 'every version has a diff button');
  await show[1].click();
  await settle();
  const get = page.fetches.find((f) => /\/diff$/.test(f.url));
  assert.equal(get.url, '/api/versions/2/diff');
  assert.equal(get.opts.headers.Authorization, `Bearer ${KEY}`);
  assert.equal(page.byId('diff-view').textContent, '+<script>alert(1)</script>');
  const code = source.replace(/\/\/.*$/gm, ''); // comments may mention the word
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(code),'the console never builds markup from server text');
});
