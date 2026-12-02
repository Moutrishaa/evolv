// Runs the real console/console.js against a stub browser to check how it handles the key.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { ROOT } from '../../test-fixtures/helpers/helpers.js';

const KEY = 'ab'.repeat(32);
const source = fs.readFileSync(path.join(ROOT, 'console', 'console.js'), 'utf8');

function run({ hash = '', stored = null, status = 200, statusBody = { app: {}, version: {}, budget: {}, lines: [] } } = {}) {
  const store = new Map(stored ? [['evolv_console_key', stored]] : []);
  const fetches = [];
  const replaced = [];
  const el = () => ({
    addEventListener() {}, append() {}, replaceChildren() {}, setAttribute() {},
    hidden: false, textContent: '', dataset: {}, scrollTop: 0, clientHeight: 0, scrollHeight: 0,
  });
  const created = []; // elements the page builds itself, with their click handlers
  const make = (tag) => {
    const listeners = {};
    const e = { ...el(), tag, disabled: false, addEventListener(type, fn) { (listeners[type] ??= []).push(fn); }, fire(type) { for (const fn of listeners[type] ?? []) fn({}); } };
    created.push(e);
    return e;
  };
  const sandbox = {
    document: { getElementById: el, querySelectorAll: () => [], createElement: make },
    location: { hash, pathname: '/', search: '' },
    history: { replaceState: (...a) => replaced.push(a) },
    localStorage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) },
    fetch: async (url, opts) => {
      fetches.push({ url, opts });
      return { ok: status === 200, status, json: async () => statusBody };
    },
    setInterval: () => 0,
    console,
  };
  vm.runInNewContext(source, sandbox);
  return { store, fetches, replaced, created };
}

test('reads the key from the URL fragment, saves it, and removes it from the address bar', async () => {
  const r = run({ hash: `#key=${KEY}` });
  assert.equal(r.store.get('evolv_console_key'), KEY);
  assert.equal(r.replaced.length, 1);
  assert.equal(r.replaced[0][2], '/', 'fragment must be cleared');
  await new Promise((res) => setImmediate(res));
  assert.equal(r.fetches[0].opts.headers.Authorization, `Bearer ${KEY}`);
});

test('uses a saved key on later visits', async () => {
  const r = run({ stored: KEY });
  await new Promise((res) => setImmediate(res));
  assert.equal(r.fetches[0].opts.headers.Authorization, `Bearer ${KEY}`);
});

test('never sends cookies or credentials, and never puts the key in a URL', async () => {
  const r = run({ stored: KEY });
  await new Promise((res) => setImmediate(res));
  for (const f of r.fetches) {
    assert.ok(!String(f.url).includes(KEY));
    assert.notEqual(f.opts.credentials, 'include');
  }
  assert.ok(!/document\.cookie/.test(source));
});

test('ignores a malformed fragment', () => {
  const r = run({ hash: '#key=not-a-real-key' });
  assert.equal(r.store.size, 0);
});

// ---------- Status shows where AI requests go ----------
async function statusRows(ai, extra = {}) {
  const rows = [];
  const el = () => ({
    addEventListener() {}, replaceChildren() { rows.length = 0; }, setAttribute() {},
    append(...c) { rows.push(...c.map((x) => x.textContent)); },
    hidden: false, textContent: '', dataset: {}, scrollTop: 0, clientHeight: 0, scrollHeight: 0,
  });
  const payload = { app: { state: 'running', pid: 1, port: 3001, uptimeMs: 0, restarts: 0 }, version: { current: 1, count: 1 }, budget: { used: 0, total: 10 }, notice: null, mode: 'normal', node: 'v26', ai, ...extra };
  const sandbox = {
    document: { getElementById: el, querySelectorAll: () => [], createElement: el },
    location: { hash: '', pathname: '/', search: '' },
    history: { replaceState() {} },
    localStorage: { getItem: () => 'ab'.repeat(32), setItem() {} },
    fetch: async () => ({ ok: true, status: 200, json: async () => payload }),
    setInterval: () => 0,
    console,
  };
  vm.runInNewContext(source, sandbox);
  await new Promise((r) => setImmediate(r));
  const pairs = {};
  for (let i = 0; i + 1 < rows.length; i += 2) pairs[rows[i]] = rows[i + 1];
  return pairs;
}

test('Status names the AI provider and model, and shows the host requests go to', async () => {
  const rows = await statusRows({ provider: 'openai', model: 'llama-3.3-70b-versatile', host: 'api.groq.com' });
  assert.equal(rows['AI provider'], 'openai (model llama-3.3-70b-versatile)');
  assert.equal(rows['AI requests go to'], 'api.groq.com');
});

test('Status copes with a demo (no host) and with an older server that sends no ai block', async () => {
  const demo = await statusRows({ provider: 'demo (scripted)', model: null, host: null });
  assert.equal(demo['AI provider'], 'demo (scripted)');
  assert.equal('AI requests go to' in demo, false);
  const none = await statusRows(undefined);
  assert.equal('AI provider' in none, false);
  assert.equal(none['Current version'], 'v1');
});

const RUNNING_ID = 'AbCdEfGhIjKlMnOpQrStUv';
const settle = () => new Promise((res) => setImmediate(res));
const statusWith = (change) => ({ app: {}, version: {}, budget: {}, lines: [], change });

test('while a change runs, Status shows a Cancel button that posts to that change with the token', async () => {
  const r = run({ stored: KEY, statusBody: statusWith({ id: RUNNING_ID, phase: 'agent' }) });
  await settle();
  const button = r.created.find((e) => e.tag === 'button');
  assert.ok(button, 'a Cancel button is shown');
  assert.equal(button.disabled, false);
  button.fire('click');
  await settle();
  const post = r.fetches.find((f) => f.opts?.method === 'POST');
  assert.equal(post.url, `/api/changes/${RUNNING_ID}/cancel`);
  assert.equal(post.opts.headers.Authorization, `Bearer ${KEY}`);
  assert.equal(post.opts.headers['Content-Type'], 'application/json');
  assert.notEqual(post.opts.credentials, 'include');
  assert.ok(!String(post.url).includes(KEY));
});

test('no Cancel button when nothing is running, and a disabled one once the change is being applied', async () => {
  const idle = run({ stored: KEY, statusBody: statusWith(null) });
  await settle();
  assert.equal(idle.created.filter((e) => e.tag === 'button').length, 0);
  const promoting = run({ stored: KEY, statusBody: statusWith({ id: RUNNING_ID, phase: 'promote' }) });
  await settle();
  const button = promoting.created.find((e) => e.tag === 'button');
  assert.ok(button);
  assert.equal(button.disabled, true, 'too late to cancel once promotion has begun');
});

// ---------- the Status dashboard ----------
const MIN = 60 * 1000;
const HOUR = 60 * MIN;

async function dashboard(payload) {
  const registry = {};
  const mk = (tag = 'div') => ({
    tag, children: [], listeners: {}, hidden: false, disabled: false, textContent: '', dataset: {}, title: '', attrs: {}, className: '', value: 0, max: 0,
    addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); },
    async click() { for (const fn of this.listeners.click ?? []) await fn({}); },
    append(...c) { this.children.push(...c); },
    replaceChildren(...c) { this.children = c; },
    setAttribute(k, v) { this.attrs[k] = v; },
  });
  const byId = (id) => (registry[id] ??= mk());
  const nav = ['status', 'history', 'models', 'logs'].map((tab) => Object.assign(mk('button'), { dataset: { tab } }));
  const text = (e) => (typeof e === 'string' ? e : [e.textContent, ...e.children.map(text)].join(' '));
  const sandbox = {
    document: { getElementById: byId, querySelectorAll: (q) => (q === 'nav button' ? nav : []), createElement: mk },
    location: { hash: '', pathname: '/', search: '' },
    history: { replaceState() {} },
    localStorage: { getItem: () => KEY, setItem() {} },
    fetch: async () => ({ ok: true, status: 200, json: async () => payload }),
    setInterval: () => 0,
    console,
  };
  vm.runInNewContext(source, sandbox);
  await settle();
  return { byId, text, nav };
}
const base = (over = {}) => ({
  app: { state: 'running', pid: 1, port: 3001, uptimeMs: HOUR + 5 * MIN, restarts: 0, recentCrashes: 0 },
  version: { current: 7, count: 7 },
  budget: { used: 192000, total: 300000 },
  notice: null, mode: 'normal', reviewMode: true, change: null, node: 'v26',
  ai: { provider: 'openai', model: 'llama-3.3-70b', host: 'api.groq.com' },
  ...over,
});

test('the dashboard says the app is running, which version, and how long it has been up', async () => {
  const d = await dashboard(base());
  assert.match(d.text(d.byId('dash-health-title')), /running/i);
  assert.match(d.byId('dash-health').className, /\bok\b/);
  const sub = d.text(d.byId('dash-health-sub'));
  assert.match(sub, /version 7/i);
  assert.match(sub, /1 h 5 min/);
  assert.equal(d.byId('dash-health-help').hidden, true, 'no help needed while all is well');
});

test('after crashes or a stop the dashboard says so in red and points to History', async () => {
  const stopped = await dashboard(base({ app: { state: 'failed', pid: null, port: 3001, uptimeMs: 0, restarts: 3, recentCrashes: 3 } }));
  assert.match(stopped.text(stopped.byId('dash-health-title')), /stopped/i);
  assert.match(stopped.byId('dash-health').className, /\bbad\b/);
  assert.equal(stopped.byId('dash-health-help').hidden, false);
  assert.match(stopped.text(stopped.byId('dash-health-help')), /history/i);
  const idle = await dashboard(base({ app: { state: 'stopped', pid: null, port: 3001, uptimeMs: 0, restarts: 0, recentCrashes: 0 } }));
  assert.match(idle.byId('dash-health').className, /\bbad\b/);
});

test('while the app restarts after a crash the dashboard shows amber', async () => {
  const d = await dashboard(base({ app: { state: 'backoff', pid: null, port: 3001, uptimeMs: 0, restarts: 1, recentCrashes: 1 } }));
  assert.match(d.text(d.byId('dash-health-title')), /restarting/i);
  assert.match(d.byId('dash-health').className, /\bwarn\b/);
});

test('the open-History button on the dashboard switches to the History tab', async () => {
  const d = await dashboard(base({ app: { state: 'failed', pid: null, port: 3001, uptimeMs: 0, restarts: 3, recentCrashes: 3 } }));
  await d.byId('dash-open-history').click();
  await settle();
  assert.equal(d.byId('tab-history').hidden, false);
});

test('the budget card shows a bar and used / total with thousands separators', async () => {
  const d = await dashboard(base());
  const bar = d.byId('dash-budget-bar');
  assert.equal(bar.value, 192000);
  assert.equal(bar.max, 300000);
  assert.match(d.text(d.byId('dash-budget-text')), /192,000 \/ 300,000/);
  assert.match(d.text(d.byId('dash-budget-text')), /64%/);
  assert.match(bar.className, /\bok\b/);
});

test('the budget bar turns amber at 80% and red when spent, and never divides by zero', async () => {
  const amber = await dashboard(base({ budget: { used: 240000, total: 300000 } }));
  assert.match(amber.byId('dash-budget-bar').className, /\bwarn\b/);
  const red = await dashboard(base({ budget: { used: 300000, total: 300000 } }));
  assert.match(red.byId('dash-budget-bar').className, /\bbad\b/);
  const over = await dashboard(base({ budget: { used: 400000, total: 300000 } }));
  assert.match(over.text(over.byId('dash-budget-text')), /100%/);
  const zero = await dashboard(base({ budget: { used: 0, total: 0 } }));
  assert.ok(!/NaN|Infinity/.test(zero.text(zero.byId('dash-budget-text'))));
});

test('the AI card shows the provider, model and host, and copes with none', async () => {
  const d = await dashboard(base());
  assert.match(d.text(d.byId('dash-ai-model')), /llama-3\.3-70b/);
  assert.match(d.text(d.byId('dash-ai-model')), /openai/);
  assert.equal(d.text(d.byId('dash-ai-host')).trim(), 'api.groq.com');
  const none = await dashboard(base({ ai: undefined }));
  assert.ok(none.text(none.byId('dash-ai-model')).length > 0, 'it still says something');
  const demo = await dashboard(base({ ai: { provider: 'demo (scripted)', model: null, host: null } }));
  assert.match(demo.text(demo.byId('dash-ai-model')), /demo/);
});

test('the notice card appears only when there is a notice, and shows it as text', async () => {
  const msg = 'The new version did not start properly, so Evolv put version 6 back. <b>Nothing was lost.</b>';
  const d = await dashboard(base({ notice: { kind: 'rolled_back', message: msg, at: '2026-12-01T10:00:00Z' } }));
  assert.equal(d.byId('dash-notice').hidden, false);
  assert.equal(d.byId('dash-notice-text').textContent, msg);
  const none = await dashboard(base());
  assert.equal(none.byId('dash-notice').hidden, true);
});

test('a damaged usage record is shown on the notice card too', async () => {
  const d = await dashboard(base({ budget: { used: 0, total: 300000, problem: 'state/usage.json is damaged' } }));
  assert.equal(d.byId('dash-notice').hidden, false);
  assert.match(d.text(d.byId('dash-notice-text')), /usage\.json/);
});

test('a running change is shown in plain words with its Cancel button, outside the collapsed details', async () => {
  const d = await dashboard(base({ change: { id: RUNNING_ID, phase: 'review' } }));
  const t = d.text(d.byId('dash-change'));
  assert.match(t, /waiting for your approval/i);
  assert.ok(d.byId('dash-change').children.length > 0);
  const idle = await dashboard(base());
  assert.equal(idle.byId('dash-change').children.length, 0);
});

test('the full details list is still there for the rows the dashboard does not show', async () => {
  const d = await dashboard(base());
  const t = d.text(d.byId('status-list'));
  for (const piece of ['Process id', 'Port', 'Restarts', 'Node', 'Review mode']) assert.ok(t.includes(piece), `missing ${piece}`);
});

test('the dashboard copes with an older server that sends little', async () => {
  const d = await dashboard({ app: {}, version: {}, budget: {}, lines: [], change: null });
  assert.ok(!/NaN|undefined|Infinity/.test(d.text(d.byId('dash-health-sub'))));
  assert.ok(!/NaN|undefined|Infinity/.test(d.text(d.byId('dash-budget-text'))));
});
