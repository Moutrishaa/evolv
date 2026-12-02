// Recovery console, B1: Status and Logs. Everything from the server is written with
// textContent, never innerHTML, so log lines cannot inject markup.
// The console key is the bearer token. It arrives once in the URL fragment (never sent to a
// server), is kept in this origin's localStorage, and is sent only in the Authorization header.
// No cookies are used, so no other page can make this console act.
const API = '/api';
const KEY_STORE = 'evolv_console_key';
let memoryKey = null;
const fromHash = /^#key=([0-9a-f]{64})$/.exec(location.hash);
if (fromHash) {
  memoryKey = fromHash[1];
  try { localStorage.setItem(KEY_STORE, memoryKey); } catch { /* private mode: keep it in memory */ }
  history.replaceState(null, '', location.pathname + location.search);
}
function currentKey() {
  if (memoryKey) return memoryKey;
  try { return localStorage.getItem(KEY_STORE); } catch { return null; }
}
const tabs = { status: document.getElementById('tab-status'), history: document.getElementById('tab-history'), review: document.getElementById('tab-review'), models: document.getElementById('tab-models'), ask: document.getElementById('tab-ask'), logs: document.getElementById('tab-logs') };
const statusList = document.getElementById('status-list');
const statusError = document.getElementById('status-error');
const loginHelp = document.getElementById('login-help');
const main = document.getElementById('main-content');
const logView = document.getElementById('log-view');
let active = 'status';

const navButtons = [...document.querySelectorAll('nav button')];

function selectTab(name) {
  active = name;
  for (const b of navButtons) b.setAttribute('aria-selected', String(b.dataset.tab === name));
  for (const [tabName, el] of Object.entries(tabs)) el.hidden = tabName !== name;
  refresh();
}

for (const button of navButtons) button.addEventListener('click', () => selectTab(button.dataset.tab));

class LoginNeeded extends Error {}

const PHASES = { agent: 'being written', verify: 'being checked', review: 'waiting for your approval', promote: 'being put live' };

async function getJson(path) {
  const key = currentKey();
  if (!key) throw new LoginNeeded();
  const res = await fetch(API + path, { cache: 'no-store', headers: { Authorization: 'Bearer ' + key } });
  if (res.status === 401) throw new LoginNeeded();
  if (!res.ok) throw new Error(`Request failed (${res.status})`);
  return res.json();
}

/** Cancels the running change. The server says why if it is too late. @param {string} id @param {HTMLButtonElement} button */
async function cancelChange(id, button) {
  button.disabled = true;
  button.textContent = 'Cancelling...';
  let problem = '';
  try {
    const key = currentKey();
    if (!key) throw new LoginNeeded();
    const res = await fetch(API + '/changes/' + id + '/cancel', {
      method: 'POST', cache: 'no-store', headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' }, body: '{}',
    });
    if (!res.ok) {
      problem = 'Could not cancel (error ' + res.status + ').';
      try { problem = (await res.json()).error.message || problem; } catch { /* keep the generic text */ }
    }
  } catch (err) {
    problem = err instanceof LoginNeeded ? 'Sign in first, then try again.' : 'Could not reach the supervisor to cancel.';
  }
  await refresh();
  if (problem) {
    statusError.textContent = problem;
    statusError.hidden = false;
  }
}

// ---------- Status dashboard ----------
// The dashboard elements are in the page already; this only sets their text and state, so no markup is ever built
// from server text. It must run BEFORE the details list is filled (see renderStatus).
const dash = {
  health: document.getElementById('dash-health'),
  title: document.getElementById('dash-health-title'),
  sub: document.getElementById('dash-health-sub'),
  help: document.getElementById('dash-health-help'),
  openHistory: document.getElementById('dash-open-history'),
  notice: document.getElementById('dash-notice'),
  noticeText: document.getElementById('dash-notice-text'),
  change: document.getElementById('dash-change'),
  bar: document.getElementById('dash-budget-bar'),
  budgetText: document.getElementById('dash-budget-text'),
  budgetNote: document.getElementById('dash-budget-note'),
  aiModel: document.getElementById('dash-ai-model'),
  aiHost: document.getElementById('dash-ai-host'),
  openModels: document.getElementById('dash-open-models'),
};
dash.openHistory.addEventListener('click', () => selectTab('history'));
dash.openModels.addEventListener('click', () => selectTab('models'));

const HEALTH = {
  running: ['ok', 'Your app is running'],
  backoff: ['warn', 'Your app crashed and is restarting'],
  failed: ['bad', 'Your app has stopped after repeated crashes'],
  stopped: ['bad', 'Your app is stopped'],
};

/** 192000 -> "192,000". Written out by hand so it does not depend on the browser's language. @param {unknown} n */
function fmtNum(n) {
  return String(Math.round(Number(n) || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/** How long the app has been up, in plain words. @param {unknown} ms */
function fmtUptime(ms) {
  const minutes = Math.floor((Number(ms) || 0) / 60000);
  if (minutes < 1) return 'less than a minute';
  const hours = Math.floor(minutes / 60);
  if (hours >= 24) return Math.floor(hours / 24) + ' d ' + (hours % 24) + ' h';
  return hours > 0 ? hours + ' h ' + (minutes % 60) + ' min' : minutes + ' min';
}

function renderDashboard(s) {
  const app = s.app || {};
  const [level, title] = HEALTH[app.state] || ['warn', 'Checking your app...'];
  dash.health.className = 'health ' + level;
  dash.title.textContent = title;
  const bits = [];
  if (s.version && s.version.current !== null && s.version.current !== undefined) bits.push('Version ' + s.version.current);
  if (app.state === 'running' && app.uptimeMs > 0) bits.push('up ' + fmtUptime(app.uptimeMs));
  if (app.restarts > 0) bits.push(app.restarts + (app.restarts === 1 ? ' restart' : ' restarts'));
  dash.sub.textContent = bits.join(' \u00b7 ');
  dash.help.textContent = level === 'bad' ? 'Your app is not running. Open History to undo the last change or restore an earlier version.' : '';
  dash.help.hidden = level !== 'bad';
  dash.openHistory.hidden = level !== 'bad';

  const b = s.budget || {};
  const used = Number(b.used) || 0;
  const total = Number(b.total) || 0;
  const pct = total > 0 ? Math.min(100, Math.round((used / total) * 100)) : 0;
  const spent = total > 0 && used >= total;
  dash.bar.max = total > 0 ? total : 1;
  dash.bar.value = Math.min(used, dash.bar.max);
  dash.bar.className = 'meter ' + (spent ? 'bad' : pct >= 80 ? 'warn' : 'ok');
  dash.budgetText.textContent = fmtNum(used) + ' / ' + fmtNum(total) + ' tokens (' + pct + '%)';
  dash.budgetNote.textContent = spent ? 'The budget is spent. New changes are refused until you raise TOKEN_BUDGET in the .env file.' : '';

  const ai = s.ai;
  dash.aiModel.textContent = ai ? ai.provider + (ai.model ? ' \u00b7 ' + ai.model : '') : 'Not reported';
  dash.aiHost.textContent = ai && ai.host ? ai.host : '';

  const notes = [];
  if (s.notice && s.notice.message) notes.push(s.notice.message);
  if (b.problem) notes.push('Usage record problem: ' + b.problem);
  dash.notice.hidden = notes.length === 0;
  dash.noticeText.textContent = notes.join('\n');

  dash.change.replaceChildren();
  if (s.change) {
    const dt = document.createElement('dt');
    dt.textContent = 'Change in progress';
    const dd = document.createElement('dd');
    dd.textContent = PHASES[s.change.phase] || 'running';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.textContent = 'Cancel this change';
    cancel.disabled = s.change.phase === 'promote'; // too late once it is being put live
    if (cancel.disabled) cancel.title = 'It is too late to cancel: the change is being put live.';
    cancel.addEventListener('click', () => cancelChange(s.change.id, cancel));
    dd.append(' ', cancel);
    dash.change.append(dt, dd);
  }
}

function renderStatus(s) {
  renderDashboard(s); // first: the details list below resets and refills the shared status rows
  statusList.replaceChildren();
  const rows = [
    ['App', s.app.state],
    ['Process id', s.app.pid ?? 'none'],
    ['Port', s.app.port],
    ['Uptime', `${Math.round(s.app.uptimeMs / 1000)} s`],
    ['Restarts', s.app.restarts],
    ...(typeof s.reviewMode === 'boolean' ? [['Review mode', s.reviewMode ? 'on: a change waits for your approval' : 'off: changes go live straight away']] : []),
    ['Current version', s.version.current === null ? 'none' : `v${s.version.current}`],
    ['Versions saved', s.version.count],
    ['AI usage', `${s.budget.used} / ${s.budget.total} tokens`],
    ...(s.budget.problem ? [['Usage record problem', s.budget.problem]] : []),
    ...(s.notice ? [['Notice', s.notice.message]] : []),
    ...(s.mode === 'demo' ? [['Mode', 'DEMO: scripted AI, no real model']] : []),
    ...(s.ai ? [['AI provider', `${s.ai.provider}${s.ai.model ? ` (model ${s.ai.model})` : ''}`]] : []),
    ...(s.ai && s.ai.host ? [['AI requests go to', s.ai.host]] : []),
    ['Node', s.node],
  ];
  for (const [label, value] of rows) {
    const dt = document.createElement('dt');
    dt.textContent = label;
    const dd = document.createElement('dd');
    dd.textContent = String(value);
    statusList.append(dt, dd);
  }
}

// ---------- History: undo, redo, restore and diff ----------
const undoButton = document.getElementById('history-undo');
const redoButton = document.getElementById('history-redo');
const historyList = document.getElementById('history-list');
const historyMessage = document.getElementById('history-message');
const diffTitle = document.getElementById('diff-title');
const diffNote = document.getElementById('diff-note');
const diffView = document.getElementById('diff-view');
const diffRaw = document.getElementById('diff-raw');
const clearButton = document.getElementById('history-clear');
const showHiddenButton = document.getElementById('history-show-hidden');
let history_ = null; // the last version list the server sent
let historyKey = ''; // to redraw only when it changed
let busy = false; // an undo, redo or restore is running: nothing else may be sent
let listButtons = []; // the Restore and Show changes buttons currently on screen

function say(text, problem) {
  historyMessage.textContent = text;
  historyMessage.hidden = !text;
  historyMessage.className = problem ? 'problem' : '';
}

function syncButtons() {
  const h = history_ || {};
  undoButton.disabled = busy || !h.undoable;
  undoButton.title = h.undoable ? `Removes the change made in version ${h.undoable} and goes back to how the app was before it.` : 'There is nothing to undo.';
  redoButton.disabled = busy || !h.redoable;
  redoButton.title = h.redoable ? `Brings back the change made in version ${h.redoable}.` : 'Redo is only available right after an undo.';
  for (const b of listButtons) b.disabled = busy || b.dataset.off === 'yes';
  syncClear();
}

function button(label, onClick, { off = false, title = '' } = {}) {
  const b = document.createElement('button');
  b.type = 'button';
  b.textContent = label;
  b.dataset.off = off ? 'yes' : 'no';
  if (title) b.title = title;
  b.addEventListener('click', onClick);
  listButtons.push(b);
  return b;
}

const KIND_LABELS = { undo: 'Undo', redo: 'Redo', restore: 'Restore' };

/** "5 minutes ago" for the last day, a date after that, nothing for a time that cannot be read. @param {string} iso @param {number} [now] */
function relativeTime(iso, now = Date.now()) {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return '';
  const seconds = Math.floor((now - t) / 1000);
  if (seconds < 60) return 'just now'; // also a clock that is a little ahead
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return minutes + (minutes === 1 ? ' minute ago' : ' minutes ago');
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return hours + (hours === 1 ? ' hour ago' : ' hours ago');
  return new Date(t).toLocaleDateString();
}

/**
 * Cuts a unified diff into files. Lines stay plain text; the kind only decides the colour.
 * A diff with no file header (or a cut-off one) still gives one entry.
 * @param {string} raw
 * @returns {{ name: string, added: number, removed: number, lines: { kind: string, text: string }[] }[]}
 */
function splitDiff(raw) {
  const text = String(raw || '');
  const files = [];
  if (!text) return files;
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  let cur = null;
  let inHunk = false;
  for (const line of lines) {
    const m = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
    if (m) {
      cur = { name: m[2], added: 0, removed: 0, lines: [] };
      files.push(cur);
      inHunk = false;
      continue;
    }
    if (!cur) {
      cur = { name: 'Changes', added: 0, removed: 0, lines: [] };
      files.push(cur);
      inHunk = true; // no header: every line is a content line
    }
    let kind = 'ctx';
    if (line.startsWith('@@')) { kind = 'hunk'; inHunk = true; }
    else if (!inHunk || line.startsWith('\\')) kind = 'meta';
    else if (line.startsWith('+')) { kind = 'add'; cur.added++; }
    else if (line.startsWith('-')) { kind = 'del'; cur.removed++; }
    cur.lines.push({ kind, text: line });
  }
  return files;
}

/** One file of a diff, as plain text lines. @param {ReturnType<typeof splitDiff>[number]} f */
function fileDiffBlock(f) {
  const block = document.createElement('div');
  block.className = 'diff-file';
  const head = document.createElement('div');
  head.className = 'diff-file-head';
  const name = document.createElement('span');
  name.textContent = f.name;
  const counts = document.createElement('span');
  counts.className = 'diff-counts';
  counts.textContent = '+' + f.added + ' -' + f.removed;
  head.append(name, ' ', counts);
  const body = document.createElement('div');
  body.className = 'diff-lines';
  body.append(...f.lines.map((l) => {
    const line = document.createElement('span');
    line.className = 'diff-line ' + l.kind;
    line.textContent = l.text;
    return line;
  }));
  block.append(head, body);
  return block;
}

// Restore asks first: the first click arms it, a second click within a few seconds goes ahead.
let armedRestore = null; // { btn, timer }
function disarmRestore() {
  if (!armedRestore) return;
  clearTimeout(armedRestore.timer);
  armedRestore.btn.textContent = 'Restore this version';
  armedRestore = null;
}
function restoreClicked(btn, v) {
  if (armedRestore && armedRestore.btn === btn) {
    disarmRestore();
    runOperation(`/versions/${v.id}/restore`);
    return;
  }
  disarmRestore();
  btn.textContent = 'Confirm restore';
  armedRestore = { btn, timer: setTimeout(disarmRestore, 5000) };
  say(`Restoring version ${v.id} creates a new version that looks like it. Nothing is lost: every version stays in History. Click "Confirm restore" to go ahead.`);
}

function versionRow(v, current) {
  const li = document.createElement('li');
  li.className = 'version-card' + (v.id === current ? ' current' : '');
  const head = document.createElement('div');
  head.className = 'version-head';
  const id = document.createElement('span');
  id.className = 'version-id';
  id.textContent = `v${v.id}`;
  head.append(id);
  if (v.kind) {
    const kind = document.createElement('span');
    kind.className = 'version-kind';
    kind.textContent = KIND_LABELS[v.kind] || v.kind;
    head.append(kind);
  }
  if (v.id === current) {
    const now = document.createElement('span');
    now.className = 'version-kind live';
    now.textContent = 'Live now';
    head.append(now);
  }
  const when = new Date(v.time);
  if (!Number.isNaN(when.getTime())) {
    const time = document.createElement('span');
    time.className = 'version-time';
    time.textContent = relativeTime(v.time);
    time.title = when.toLocaleString();
    head.append(time);
  }
  li.append(head);

  const summary = document.createElement('p');
  summary.className = 'version-summary';
  summary.textContent = v.summary;
  li.append(summary);

  if (v.request && !v.kind) {
    const request = document.createElement('p');
    request.className = 'version-request';
    request.textContent = `You asked: ${v.request}`;
    li.append(request);
  }
  const bits = [];
  if (v.files && v.files.length) bits.push(v.files.length + (v.files.length === 1 ? ' file' : ' files'));
  if (v.tokens > 0) bits.push(fmtNum(v.tokens) + ' tokens');
  if (bits.length) {
    const detail = document.createElement('p');
    detail.className = 'version-detail';
    detail.textContent = bits.join(' \u00b7 ');
    li.append(detail);
  }

  const holder = document.createElement('div');
  holder.className = 'version-diff';
  holder.hidden = true;
  const showButton = button('Show changes', () => toggleDiff(v.id, showButton, holder));
  const restoreButton = button('Restore this version', () => restoreClicked(restoreButton, v), { off: v.id === current, title: v.id === current ? 'This is the version that is live now.' : 'Make your app look like this version again.' });
  const row = document.createElement('div');
  row.className = 'version-buttons';
  row.append(showButton, restoreButton);
  li.append(row, holder);
  return li;
}

// ---------- Clear history: hides older versions in this browser only; nothing is deleted ----------
// What is stored is one number, the live version at the time of the clear. Versions below it are hidden.
const HIDDEN_KEY = 'evolv_history_hidden';
let hiddenBefore = readHiddenBefore();
let showHidden = false;
let clearArmed = false;
let clearTimer = null;

function readHiddenBefore() {
  try {
    const v = localStorage.getItem(HIDDEN_KEY);
    return typeof v === 'string' && /^\d{1,9}$/.test(v) ? Number(v) : 0;
  } catch {
    return 0; // storage unavailable: nothing is hidden
  }
}

/** Where the cutoff really is for this list: a stale cutoff (for example after a factory reset) is ignored. */
function cutoffFor(h) {
  return hiddenBefore <= h.current ? hiddenBefore : 0;
}

function hiddenCountFor(h) {
  const cut = cutoffFor(h);
  return h.versions.filter((v) => v.id < cut && v.id !== h.current).length;
}

function clearableCountFor(h) {
  const cut = cutoffFor(h);
  return h.versions.filter((v) => v.id < h.current && v.id >= cut).length;
}

function syncClear() {
  const h = history_;
  const n = h ? clearableCountFor(h) : 0;
  clearButton.disabled = n === 0;
  if (n === 0) clearArmed = false;
  clearButton.textContent = n === 0 ? 'Nothing to clear' : clearArmed ? `Confirm: hide ${n} older ${n === 1 ? 'version' : 'versions'}` : 'Clear history';
  const hiddenN = h ? hiddenCountFor(h) : 0;
  showHiddenButton.hidden = hiddenN === 0;
  showHiddenButton.textContent = showHidden ? 'Hide them again' : `Show hidden versions (${hiddenN})`;
}

function disarmClear() {
  clearArmed = false;
  if (clearTimer) clearTimeout(clearTimer);
  clearTimer = null;
}

function clearClicked() {
  if (!history_) return;
  const n = clearableCountFor(history_);
  if (n === 0) return;
  if (!clearArmed) {
    clearArmed = true;
    clearTimer = setTimeout(() => { disarmClear(); syncClear(); }, 5000);
    syncClear();
    return;
  }
  disarmClear();
  hiddenBefore = history_.current;
  showHidden = false;
  try { localStorage.setItem(HIDDEN_KEY, String(hiddenBefore)); } catch { /* it still works until the page is reloaded */ }
  historyKey = '';
  renderHistory(history_);
  say(`Hid ${n} older ${n === 1 ? 'version' : 'versions'} in this browser. Nothing was deleted: they are still saved, and "Show hidden versions" brings them back.`);
}
clearButton.addEventListener('click', clearClicked);
showHiddenButton.addEventListener('click', () => {
  showHidden = !showHidden;
  historyKey = '';
  renderHistory(history_);
});

function renderHistory(h) {
  const cut = cutoffFor(h);
  const key = JSON.stringify([h, cut, showHidden]);
  if (key === historyKey) return syncButtons();
  historyKey = key;
  history_ = h;
  listButtons = [];
  disarmRestore();
  const visible = h.versions.filter((v) => showHidden || v.id >= cut || v.id === h.current);
  historyList.replaceChildren(...visible.map((v) => versionRow(v, h.current)));
  syncButtons();
}

/** Sends one POST with the token. Returns { ok, body } and never throws. @param {string} path */
async function post(path) {
  try {
    const key = currentKey();
    if (!key) throw new LoginNeeded();
    const res = await fetch(API + path, { method: 'POST', cache: 'no-store', headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' }, body: '{}' });
    let body = null;
    try { body = await res.json(); } catch { /* no JSON body */ }
    return { ok: res.ok, status: res.status, body };
  } catch (err) {
    return { ok: false, status: 0, body: { error: { message: err instanceof LoginNeeded ? 'Sign in first, then try again.' : 'Could not reach the supervisor.' } } };
  }
}

async function runOperation(path) {
  if (busy) return;
  busy = true;
  syncButtons();
  say('Checking the version, then putting it live. This can take a few seconds. Please wait...');
  const r = await post(path);
  busy = false;
  if (r.ok && r.body && r.body.version) say(`Done. Your app is now on version ${r.body.version.id}: ${r.body.version.summary}`);
  else say((r.body && r.body.error && r.body.error.message) || `That did not work (error ${r.status}). Your app was not changed.`, true);
  historyKey = '';
  await refresh();
}

/** Opens or closes the changes of one version under its card. */
async function toggleDiff(id, showButton, holder) {
  if (!holder.hidden) {
    holder.hidden = true;
    showButton.textContent = 'Show changes';
    return;
  }
  try {
    const d = await getJson(`/versions/${id}/diff`);
    const files = splitDiff(d.diff);
    const kids = files.map(fileDiffBlock);
    if (!kids.length) {
      const none = document.createElement('p');
      none.textContent = '(this version changed no files)';
      kids.push(none);
    }
    if (d.truncated) {
      const note = document.createElement('p');
      note.className = 'version-note';
      note.textContent = 'This change is large, so only the first part is shown.';
      kids.push(note);
    }
    holder.replaceChildren(...kids);
    holder.hidden = false;
    showButton.textContent = 'Hide changes';
    // The raw text stays available for copying.
    diffTitle.textContent = `Changes in version ${id}`;
    diffTitle.hidden = false;
    diffNote.textContent = d.truncated ? 'This change is large, so only the first part is shown.' : '';
    diffNote.hidden = !d.truncated;
    diffView.textContent = d.diff || '(this version changed no files)';
    diffView.hidden = false;
    diffRaw.hidden = false;
  } catch (err) {
    say(err instanceof LoginNeeded ? 'Sign in first, then try again.' : `Could not load the changes: ${err.message}`, true);
  }
}

undoButton.addEventListener('click', () => runOperation('/versions/undo'));
redoButton.addEventListener('click', () => runOperation('/versions/redo'));

async function refresh() {
  try {
    if (active === 'status') renderStatus(await getJson('/status'));
    else if (active === 'history') renderHistory(await getJson('/versions'));
    else {
      const { lines } = await getJson('/logs');
      const stick = logView.scrollTop + logView.clientHeight >= logView.scrollHeight - 8;
      logView.textContent = lines.map((l) => `${l.time}  ${l.text}`).join('\n') || '(no log lines yet)';
      if (stick) logView.scrollTop = logView.scrollHeight;
    }
    statusError.hidden = true;
    loginHelp.hidden = true;
    main.hidden = false;
  } catch (err) {
    if (err instanceof LoginNeeded) {
      loginHelp.hidden = false;
      main.hidden = true;
      return;
    }
    statusError.textContent = `Could not reach the supervisor: ${err.message}`;
    statusError.hidden = false;
  }
}

// ---------- Review: look at a change before it goes live, then Accept or Reject ----------
// The live app and the preview are shown in two sandboxed iframes with a before/after slider. The preview is
// AI-written code, so: the frames are sandboxed (no top navigation, no popups) BEFORE they get an address, they
// only ever get a plain http://127.0.0.1:<port>/ address, and the server's text is only ever written as text.
const FRAME_SANDBOX = 'allow-scripts allow-same-origin allow-forms';
const SAFE_FRAME_URL = /^http:\/\/127\.0\.0\.1:(\d{1,5})\/$/;
const reviewTab = navButtons.find((b) => b.dataset.tab === 'review');
const reviewEls = {
  title: document.getElementById('review-title'),
  request: document.getElementById('review-request'),
  expires: document.getElementById('review-expires'),
  files: document.getElementById('review-files'),
  live: document.getElementById('frame-live'),
  next: document.getElementById('frame-new'),
  divider: document.getElementById('compare-divider'),
  range: document.getElementById('compare-range'),
  accept: document.getElementById('review-accept'),
  reject: document.getElementById('review-reject'),
  message: document.getElementById('review-message'),
  diff: document.getElementById('review-diff'),
  diffNote: document.getElementById('review-diff-note'),
};
let shownReviewId = null; // the change the Review tab is currently showing
let reviewBusy = false; // Accept or Reject is being carried out
let previewVisible = false; // the preview could be shown; without it Accept stays off

/** An address is only used if it is exactly http://127.0.0.1:<port>/ with a real port. @param {unknown} url */
function safeFrameUrl(url) {
  if (typeof url !== 'string') return null;
  const m = SAFE_FRAME_URL.exec(url);
  const port = m ? Number(m[1]) : 0;
  return m && port >= 1 && port <= 65535 ? url : null;
}

function sayReview(text, problem) {
  reviewEls.message.textContent = text;
  reviewEls.message.hidden = !text;
  reviewEls.message.className = problem ? 'problem' : '';
}

function syncReviewButtons() {
  reviewEls.accept.disabled = reviewBusy || !previewVisible;
  reviewEls.reject.disabled = reviewBusy;
}

/** Moves the "after" side from the slider: a plain number from 0 to 100, never anything else. */
function moveSlider() {
  let pct = Number.parseFloat(String(reviewEls.range.value).trim());
  if (!Number.isFinite(pct)) pct = 50;
  pct = Math.min(100, Math.max(0, pct));
  reviewEls.next.style.clipPath = 'inset(0 0 0 ' + pct + '%)';
  reviewEls.divider.style.left = pct + '%';
}
reviewEls.range.addEventListener('input', moveSlider);

/** Sandbox first, then the address. @param {HTMLIFrameElement} frame @param {string} url */
function loadFrame(frame, url) {
  frame.setAttribute('sandbox', FRAME_SANDBOX);
  frame.setAttribute('referrerpolicy', 'no-referrer');
  frame.src = url;
}

function showReview(r) {
  reviewTab.hidden = false;
  if (r.id === shownReviewId) return; // same change: do not reset the preview while it is being looked at
  shownReviewId = r.id;
  reviewEls.title.textContent = r.summary;
  reviewEls.request.textContent = 'You asked: ' + r.request;
  reviewEls.expires.textContent = Number.isNaN(Date.parse(r.expiresAt)) ? '' : 'Decide before ' + new Date(r.expiresAt).toLocaleTimeString() + ', or it is discarded.';
  reviewEls.files.replaceChildren(...r.files.map((f) => {
    const li = document.createElement('li');
    li.textContent = f.status + ': ' + f.path;
    return li;
  }));
  reviewEls.diff.textContent = r.diff;
  reviewEls.diffNote.textContent = r.truncated ? 'This change is large, so only the first part is shown.' : '';
  reviewEls.diffNote.hidden = !r.truncated;

  const live = safeFrameUrl(r.liveUrl);
  const preview = safeFrameUrl(r.previewUrl);
  if (live) loadFrame(reviewEls.live, live);
  if (preview) loadFrame(reviewEls.next, preview);
  previewVisible = Boolean(live && preview);
  reviewEls.range.value = '50';
  moveSlider();
  sayReview(previewVisible ? '' : 'The preview address looks wrong, so it is not shown. You can only reject this change.', !previewVisible);
  reviewBusy = false;
  syncReviewButtons();
  selectTab('review'); // opens by itself, once per change
}

function hideReview() {
  reviewTab.hidden = true;
  if (shownReviewId === null) return;
  shownReviewId = null;
  reviewEls.live.src = 'about:blank'; // stop the old pages running inside the console
  reviewEls.next.src = 'about:blank';
  if (active === 'review') selectTab('status');
}

async function checkReview() {
  try {
    const body = await getJson('/review');
    if (body && body.review) showReview(body.review);
    else hideReview();
  } catch {
    /* refresh() already tells the owner when the supervisor cannot be reached */
  }
}

async function decide(path) {
  if (reviewBusy) return;
  reviewBusy = true;
  syncReviewButtons();
  sayReview('Checking and putting it live, or discarding it. This can take a few seconds. Please wait...');
  const r = await post(path);
  reviewBusy = false;
  if (r.ok && r.body && r.body.version) sayReview('Done. Version ' + r.body.version.id + ' is live: ' + r.body.version.summary);
  else if (r.ok && r.body && r.body.rejected) sayReview('The change was rejected and discarded. Your app was not changed.');
  else sayReview((r.body && r.body.error && r.body.error.message) || 'That did not work (error ' + r.status + '). Your app was not changed.', true);
  syncReviewButtons();
  await checkReview();
  await refresh();
}
reviewEls.accept.addEventListener('click', () => decide('/review/accept'));
reviewEls.reject.addEventListener('click', () => decide('/review/reject'));

function tick() {
  refresh();
  checkReview();
}

tick();
setInterval(tick, 3000);
