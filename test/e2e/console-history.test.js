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
function start({ history = VERSIONS, diff = { id: 2, diff: '+<script>alert(1)</script>', files: [], truncated: false }, post = { status: 200, body: { version: { id: 4 } } }, postGate = null, saved = {}, storeThrows = false } = {}) {
  const registry = {};
  const fetches = [];
  const store = new Map(Object.entries(saved));
  const timeouts = [];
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
    localStorage: {
      getItem: (k) => (k === 'evolv_console_key' ? KEY : store.get(k) ?? null),
      setItem: (k, v) => { if (storeThrows) throw new Error('storage blocked'); store.set(k, String(v)); },
    },
    setTimeout: (fn, ms) => { const t = { fn, ms, cleared: false }; timeouts.push(t); return t; },
    clearTimeout: (t) => { if (t) t.cleared = true; },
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
  return { byId, fetches, nav, text, all, historyTab: nav[2], sandbox, store, timeouts };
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
  await restores[2].click(); // the first click only asks for confirmation
  await settle();
  assert.equal(page.fetches.filter((f) => f.opts.method === 'POST').length, 0, 'nothing is sent by the first click');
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

// ---------- the timeline ----------
const TWO_FILES = [
  'diff --git a/public/style.css b/public/style.css',
  'index 111..222 100644',
  '--- a/public/style.css',
  '+++ b/public/style.css',
  '@@ -1,2 +1,3 @@',
  ' h1 { color: red; }',
  '-p { color: blue; }',
  '+p { color: navy; }',
  '+<script>alert(1)</script>',
  'diff --git a/public/<b>notes</b>.html b/public/<b>notes</b>.html',
  'new file mode 100644',
  '--- /dev/null',
  '+++ b/public/<b>notes</b>.html',
  '@@ -0,0 +1 @@',
  '+<p>Notes</p>',
].join('\n');
const cards = (page) => page.byId('history-list').children;

test('each version is a card with its summary, request, file count and token cost', async () => {
  const page = await openHistory();
  const t = page.text(cards(page)[0]);
  for (const piece of ['v3', 'Made the heading bigger.', 'You asked: Make the heading bigger', '1 file', '1,200 tokens']) assert.ok(t.includes(piece), `missing "${piece}" in: ${t}`);
  const undo = page.text(cards(page)[1]);
  assert.ok(!undo.includes('You asked'), 'an undo has no request line');
  assert.ok(/Undo/.test(undo));
});

test('only the live version says "Live now"', async () => {
  const page = await openHistory();
  const flags = cards(page).map((li) => page.text(li).includes('Live now'));
  assert.deepEqual(flags, [true, false, false]);
});

test('the time is shown in plain words and the full time is kept as a tooltip', async () => {
  const page = await openHistory();
  const times = page.all(cards(page)[0]).filter((e) => /version-time/.test(e.className ?? ''));
  assert.equal(times.length, 1);
  assert.ok(times[0].textContent.length > 0);
  assert.match(times[0].title, /\d/);
});

test('relativeTime speaks in plain words for the last day and gives a date after that', async () => {
  const { sandbox } = start();
  const now = Date.parse('2026-12-01T12:00:00Z');
  const ago = (ms) => new Date(now - ms).toISOString();
  assert.equal(sandbox.relativeTime(ago(10 * 1000), now), 'just now');
  assert.equal(sandbox.relativeTime(ago(60 * 1000), now), '1 minute ago');
  assert.equal(sandbox.relativeTime(ago(5 * 60 * 1000), now), '5 minutes ago');
  assert.equal(sandbox.relativeTime(ago(3600 * 1000), now), '1 hour ago');
  assert.equal(sandbox.relativeTime(ago(2 * 3600 * 1000), now), '2 hours ago');
  const old = sandbox.relativeTime(ago(3 * 24 * 3600 * 1000), now);
  assert.ok(old.length > 0 && !/ago/.test(old));
  assert.equal(sandbox.relativeTime('not a date', now), '');
  assert.equal(sandbox.relativeTime(new Date(now + 99999).toISOString(), now), 'just now', 'a clock a little ahead is not "in the future"');
});

// ---------- the per-file diff ----------
test('splitDiff cuts a diff into files with plain-text lines and +/- counts', async () => {
  const { sandbox } = start();
  const files = JSON.parse(JSON.stringify(sandbox.splitDiff(TWO_FILES)));
  assert.deepEqual(files.map((f) => [f.name, f.added, f.removed]), [['public/style.css', 2, 1], ['public/<b>notes</b>.html', 1, 0]]);
  assert.ok(files[0].lines.some((l) => l.kind === 'add' && l.text === '+<script>alert(1)</script>'));
  assert.ok(files[0].lines.some((l) => l.kind === 'del' && l.text === '-p { color: blue; }'));
  assert.ok(files[0].lines.some((l) => l.kind === 'hunk'));
  assert.ok(!files[0].lines.some((l) => l.kind === 'add' && l.text.startsWith('+++')), 'the file header is not counted as an added line');
});

test('splitDiff copes with no diff, a diff with no file header, and a cut-off diff', async () => {
  const { sandbox } = start();
  assert.deepEqual(JSON.parse(JSON.stringify(sandbox.splitDiff(''))), []);
  const bare = JSON.parse(JSON.stringify(sandbox.splitDiff('+<script>alert(1)</script>')));
  assert.equal(bare.length, 1);
  assert.equal(bare[0].name, 'Changes');
  assert.equal(bare[0].added, 1);
  const cut = JSON.parse(JSON.stringify(sandbox.splitDiff(TWO_FILES.slice(0, 120))));
  assert.equal(cut.length, 1);
});

test('Show changes opens the diff under that card, file by file, as text, and a second click closes it', async () => {
  const page = await openHistory({ diff: { id: 3, diff: TWO_FILES, files: [], truncated: false } });
  const card = cards(page)[0];
  const show = page.all(card).find((e) => e.tag === 'button' && /show changes/i.test(e.textContent));
  await show.click();
  await settle();
  const t = page.text(card);
  assert.ok(t.includes('public/style.css'));
  assert.ok(t.includes('public/<b>notes</b>.html'), 'a file name that looks like markup stays text');
  assert.ok(t.includes('+2'), 'counts are shown');
  const lineEls = page.all(card).filter((e) => /\b(add|del)\b/.test(e.className ?? ''));
  assert.ok(lineEls.some((e) => e.textContent === '+<script>alert(1)</script>' && /add/.test(e.className)));
  assert.ok(lineEls.some((e) => e.textContent === '-p { color: blue; }' && /del/.test(e.className)));
  assert.match(show.textContent, /hide changes/i);
  await show.click();
  assert.match(show.textContent, /show changes/i);
  const holder = page.all(card).find((e) => /version-diff/.test(e.className ?? ''));
  assert.equal(holder.hidden, true);
});

test('a truncated diff says so under the card', async () => {
  const page = await openHistory({ diff: { id: 3, diff: TWO_FILES, files: [], truncated: true } });
  const show = page.all(cards(page)[0]).find((e) => e.tag === 'button' && /show changes/i.test(e.textContent));
  await show.click();
  await settle();
  assert.match(page.text(cards(page)[0]), /large|first part/i);
});

// ---------- restore asks first ----------
test('Restore needs a confirming click, says what it will do, and the confirmation expires', async () => {
  const page = await openHistory();
  const restore = () => buttons(page).filter((b) => /restore|confirm/i.test(b.textContent))[2];
  const first = restore();
  await first.click();
  await settle();
  assert.match(first.textContent, /confirm/i);
  assert.match(page.byId('history-message').textContent, /new version/i);
  assert.match(page.byId('history-message').textContent, /nothing is lost|nothing is deleted/i);
  assert.equal(page.fetches.filter((f) => f.opts.method === 'POST').length, 0);
  const expire = page.timeouts.find((t) => !t.cleared && t.ms >= 3000);
  assert.ok(expire, 'the confirmation only lasts a few seconds');
  expire.cleared = true;
  expire.fn();
  assert.match(first.textContent, /restore/i);
  assert.ok(!/confirm/i.test(first.textContent));
  await first.click(); // starts over as a first click
  await settle();
  assert.equal(page.fetches.filter((f) => f.opts.method === 'POST').length, 0);
});

test('arming one Restore disarms the one before it', async () => {
  const page = await openHistory();
  const list = () => buttons(page).filter((b) => /restore|confirm/i.test(b.textContent));
  const [, second, third] = list();
  await third.click();
  await second.click();
  assert.ok(/confirm/i.test(second.textContent));
  assert.ok(!/confirm/i.test(third.textContent), 'the first one went back to normal');
});

// ---------- Clear history: hides in this browser, deletes nothing ----------
const CLEAR = 'history-clear';
const SHOWN = 'history-show-hidden';
const ids = (page) => cards(page).map((li) => /v(\d+)/.exec(page.text(li))[1]);

test('Clear history asks to confirm first, and the confirmation expires', async () => {
  const page = await openHistory();
  const clear = page.byId(CLEAR);
  assert.equal(clear.disabled, false);
  await clear.click();
  assert.match(clear.textContent, /confirm/i);
  assert.match(clear.textContent, /2/, 'it says how many it will hide');
  assert.deepEqual(ids(page), ['3', '2', '1'], 'nothing is hidden by the first click');
  const expire = page.timeouts.find((t) => !t.cleared && t.ms >= 3000);
  assert.ok(expire);
  expire.cleared = true;
  expire.fn();
  assert.match(clear.textContent, /clear history/i);
  assert.ok(!/confirm/i.test(clear.textContent));
});

test('confirming hides every version except the live one, deletes nothing, and sends nothing to the server', async () => {
  const page = await openHistory();
  await page.byId(CLEAR).click();
  await page.byId(CLEAR).click();
  await settle();
  assert.deepEqual(ids(page), ['3']);
  assert.equal(page.store.get('evolv_history_hidden'), '3');
  assert.equal(page.fetches.filter((f) => f.opts.method === 'POST').length, 0);
  assert.equal(page.fetches.filter((f) => f.opts.method === 'DELETE').length, 0);
  assert.match(page.byId('history-message').textContent, /nothing (was )?deleted/i);
  assert.equal(page.byId(SHOWN).hidden, false);
  assert.match(page.byId(SHOWN).textContent, /\(2\)/);
  assert.equal(page.byId(CLEAR).disabled, true, 'there is nothing left to clear');
  assert.match(page.byId(CLEAR).textContent, /nothing to clear/i);
});

test('"Show hidden versions" brings them back, and "Hide them again" hides them once more', async () => {
  const page = await openHistory();
  await page.byId(CLEAR).click();
  await page.byId(CLEAR).click();
  await settle();
  await page.byId(SHOWN).click();
  assert.deepEqual(ids(page), ['3', '2', '1']);
  assert.match(page.byId(SHOWN).textContent, /hide them again/i);
  await page.byId(SHOWN).click();
  assert.deepEqual(ids(page), ['3']);
});

test('a version saved after clearing shows up, and the cutoff survives a reload', async () => {
  const newer = { current: 4, undoable: 4, redoable: null, versions: [{ id: 4, time: '2026-11-28T10:00:00+00:00', summary: 'Added notes.', request: 'Add notes', files: [], tokens: 5 }, ...VERSIONS.versions] };
  const page = await openHistory({ history: newer, saved: { evolv_history_hidden: '3' } });
  assert.deepEqual(ids(page), ['4', '3'], 'older ones stay hidden after a reload; the new one shows');
  assert.match(page.byId(SHOWN).textContent, /\(2\)/);
});

test('a hidden version can still be restored after it is shown again', async () => {
  const page = await openHistory({ saved: { evolv_history_hidden: '3' } });
  assert.deepEqual(ids(page), ['3']);
  await page.byId(SHOWN).click();
  const restore = buttons(page).filter((b) => /restore|confirm/i.test(b.textContent))[2];
  await restore.click();
  await restore.click();
  await settle();
  assert.equal(page.fetches.find((f) => f.opts.method === 'POST').url, '/api/versions/1/restore');
});

test('Undo and Redo are not affected by hiding versions', async () => {
  const page = await openHistory();
  await page.byId(CLEAR).click();
  await page.byId(CLEAR).click();
  await settle();
  assert.equal(page.byId('history-undo').disabled, false);
  await page.byId('history-undo').click();
  await settle();
  assert.equal(page.fetches.find((f) => f.opts.method === 'POST').url, '/api/versions/undo');
});

test('with only one version there is nothing to clear', async () => {
  const page = await openHistory({ history: { current: 1, undoable: null, redoable: null, versions: [VERSIONS.versions[2]] } });
  assert.equal(page.byId(CLEAR).disabled, true);
  assert.equal(page.byId(SHOWN).hidden, true);
});

test('blocked browser storage does not break Clear history: it works until the page is reloaded', async () => {
  const page = await openHistory({ storeThrows: true });
  await page.byId(CLEAR).click();
  await page.byId(CLEAR).click();
  await settle();
  assert.deepEqual(ids(page), ['3']);
});

test('a damaged saved cutoff is ignored, including a console key stored under the wrong name', async () => {
  for (const bad of ['abc', '-5', '3.5', '999999999999', KEY, '']) {
    const page = await openHistory({ saved: { evolv_history_hidden: bad } });
    assert.deepEqual(ids(page), ['3', '2', '1'], `bad value ${bad.slice(0, 8)}`);
  }
});
