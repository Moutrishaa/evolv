// The review page: shown inside the owner's app page while a change waits for approval (MVP PRD section 18).
// It holds the whole decision UI, so the AI-written app page contains none of it and cannot fake or press it.
// - The console key is read from this origin's storage, like the console does. It is never put in a URL.
// - Everything the server says is written as text, never as markup.
// - The live app and the preview are shown in sandboxed iframes, and only ever from http://127.0.0.1:<port>/.
// - Accept stays off until the browser reports the buttons fully visible and uncovered (clickjacking guard).
const API = '/api';
const KEY_STORE = 'evolv_console_key';
const FRAME_SANDBOX = 'allow-scripts allow-same-origin allow-forms';
const SAFE_FRAME_URL = /^http:\/\/127\.0\.0\.1:(\d{1,5})\/$/;
const PARENT_ORIGIN = /^http:\/\/(127\.0\.0\.1|localhost):\d{1,5}$/;
const SETTLE_MS = 1000; // how long the buttons must stay visible before Accept can be used
const CONFIRM_MS = 8000; // without the visibility check: how long the "click again" stays valid

const el = {
  login: document.getElementById('rf-login'),
  main: document.getElementById('rf-main'),
  title: document.getElementById('rf-title'),
  request: document.getElementById('rf-request'),
  expires: document.getElementById('rf-expires'),
  files: document.getElementById('rf-files'),
  risk: document.getElementById('rf-risk'),
  stage: document.getElementById('compare-stage'),
  handle: document.getElementById('compare-handle'),
  idle: document.getElementById('rf-idle'),
  live: document.getElementById('frame-live'),
  next: document.getElementById('frame-new'),
  divider: document.getElementById('compare-divider'),
  range: document.getElementById('compare-range'),
  actions: document.getElementById('rf-actions'),
  accept: document.getElementById('rf-accept'),
  reject: document.getElementById('rf-reject'),
  hide: document.getElementById('rf-hide'),
  message: document.getElementById('rf-message'),
  diff: document.getElementById('rf-diff'),
  diffNote: document.getElementById('rf-diff-note'),
};

let shownId = null; // the change currently on screen
let liveOrigin = null; // where the live app is, to know which page is around us when the browser will not say
let busy = false; // Accept or Reject is being carried out
let previewVisible = false; // the preview could be shown; without it Accept can never be switched on
let closedSent = false;
const ACCEPT_LABEL = 'Accept and put it live';

class LoginNeeded extends Error {}

function currentKey() {
  let key = null;
  try { key = localStorage.getItem(KEY_STORE); } catch { /* storage unavailable */ }
  return typeof key === 'string' && /^[0-9a-f]{64}$/.test(key) ? key : null;
}

/** One request with the token. Returns { ok, status, body } and never throws except LoginNeeded. */
async function call(path, method) {
  const key = currentKey();
  if (!key) throw new LoginNeeded();
  const opts = { cache: 'no-store', headers: { Authorization: 'Bearer ' + key } };
  if (method === 'POST') {
    opts.method = 'POST';
    opts.headers['Content-Type'] = 'application/json';
    opts.body = '{}';
  }
  let res;
  try {
    res = await fetch(API + path, opts);
  } catch {
    return { ok: false, status: 0, body: { error: { message: 'Could not reach the supervisor.' } } };
  }
  let body = null;
  try { body = await res.json(); } catch { /* no JSON body */ }
  if (res.status === 401) throw new LoginNeeded();
  return { ok: res.ok, status: res.status, body };
}

// ---------- the page around us ----------
/** Where we may send messages: the page that frames us, if it is a plain loopback address; never a wildcard. */
function parentOrigins() {
  const ancestor = typeof location === 'object' && location.ancestorOrigins && location.ancestorOrigins[0];
  if (ancestor) return PARENT_ORIGIN.test(ancestor) ? [ancestor] : [];
  if (!liveOrigin) return [];
  return [liveOrigin, liveOrigin.replace('127.0.0.1', 'localhost')];
}

function tellParent(what) {
  for (const origin of parentOrigins()) window.parent.postMessage({ evolvReview: what }, origin);
}

// ---------- showing the change ----------
function say(text, problem) {
  el.message.textContent = text;
  el.message.hidden = !text;
  el.message.className = problem ? 'problem' : '';
}

/** An address is only used if it is exactly http://127.0.0.1:<port>/ with a real port. @param {unknown} url */
function safeFrameUrl(url) {
  if (typeof url !== 'string') return null;
  const m = SAFE_FRAME_URL.exec(url);
  const port = m ? Number(m[1]) : 0;
  return m && port >= 1 && port <= 65535 ? url : null;
}

function moveSlider() {
  let pct = Number.parseFloat(String(el.range.value).trim());
  if (!Number.isFinite(pct)) pct = 50;
  pct = Math.min(100, Math.max(0, pct));
  el.next.style.clipPath = 'inset(0 0 0 ' + pct + '%)';
  el.divider.style.left = pct + '%';
  el.handle.setAttribute('aria-valuenow', String(Math.round(pct)));
}
el.range.addEventListener('input', moveSlider);

// Dragging the labelled handle. Pointer capture keeps the drag going while the pointer is over the iframes.
let dragging = false;
function dragTo(clientX) {
  const box = el.stage.getBoundingClientRect();
  if (!box || !(box.width > 0)) return;
  const pct = Math.round(Math.min(100, Math.max(0, ((clientX - box.left) / box.width) * 100)));
  el.range.value = String(pct);
  moveSlider();
}
el.handle.addEventListener('pointerdown', (ev) => {
  dragging = true;
  if (typeof ev.preventDefault === 'function') ev.preventDefault();
  if (typeof el.handle.setPointerCapture === 'function') {
    try { el.handle.setPointerCapture(ev.pointerId); } catch { /* the drag still works without capture */ }
  }
});
el.handle.addEventListener('pointermove', (ev) => {
  if (dragging) dragTo(Number(ev.clientX));
});
el.handle.addEventListener('keydown', (ev) => {
  const now = Number.parseFloat(String(el.range.value)) || 0;
  const next = { ArrowLeft: now - 5, ArrowDown: now - 5, ArrowRight: now + 5, ArrowUp: now + 5, Home: 0, End: 100 }[ev.key];
  if (next === undefined) return;
  if (typeof ev.preventDefault === 'function') ev.preventDefault();
  el.range.value = String(Math.min(100, Math.max(0, next)));
  moveSlider();
});
const endDrag = () => { dragging = false; };
el.handle.addEventListener('pointerup', endDrag);
el.handle.addEventListener('pointercancel', endDrag);

// ---------- the risk hint ----------
// A plain-words hint worked out from the file list the server already sent. It is a hint, not a verdict.
/** @param {{path: string, status: string}[]} files */
function describeRisk(files) {
  const list = Array.isArray(files) ? files : [];
  const count = (status) => list.filter((f) => f.status === status).length;
  const lower = (f) => String(f.path).toLowerCase();
  const added = count('added');
  const deleted = count('deleted');
  const edited = list.length - added - deleted;
  const serverTouched = list.some((f) => lower(f) === 'server.js');
  const configTouched = list.some((f) => lower(f) === 'evolv.json');
  const newPage = list.some((f) => f.status === 'added' && lower(f).endsWith('.html'));
  const notes = [];
  if (serverTouched) notes.push('Changes server.js, which changes how the app runs.');
  if (newPage) notes.push('Adds a new page.');
  if (deleted > 0) notes.push(deleted === 1 ? 'Removes a file.' : 'Removes ' + deleted + ' files.');
  if (configTouched) notes.push('Changes evolv.json, the list of pages Evolv checks.');
  let level = 'low';
  let label = 'Small change';
  if (serverTouched) { level = 'high'; label = 'Look closely'; }
  else if (configTouched || deleted > 0 || newPage || list.length >= 5) { level = 'mid'; label = 'Worth a look'; }
  const parts = [];
  if (added) parts.push(added + ' added');
  if (edited) parts.push(edited + ' edited');
  if (deleted) parts.push(deleted + ' deleted');
  const head = label + ': ' + list.length + (list.length === 1 ? ' file' : ' files') + ' changed' + (parts.length ? ' (' + parts.join(', ') + ')' : '');
  return { level, head, notes };
}

function showRisk(files) {
  const { level, head, notes } = describeRisk(files);
  const headline = document.createElement('p');
  headline.className = 'risk-head';
  headline.textContent = head;
  const kids = [headline];
  if (notes.length) {
    const ul = document.createElement('ul');
    ul.append(...notes.map((n) => { const li = document.createElement('li'); li.textContent = n; return li; }));
    kids.push(ul);
  }
  const hint = document.createElement('p');
  hint.className = 'risk-hint';
  hint.textContent = 'This is a hint worked out from the file list, not a guarantee. Look at the preview before you accept.';
  kids.push(hint);
  el.risk.className = 'risk ' + level;
  el.risk.replaceChildren(...kids);
}

/** Sandbox first, then the address. */
function loadFrame(frame, url) {
  frame.setAttribute('sandbox', FRAME_SANDBOX);
  frame.setAttribute('referrerpolicy', 'no-referrer');
  frame.src = url;
}

// ---------- the clickjacking guard ----------
// A hostile page could float an invisible copy of this page over its own fake button. So Accept works only
// while the browser says the buttons are fully on screen and not covered (IntersectionObserver v2), for a second.
const hasVisibilityCheck =
  typeof IntersectionObserver === 'function' && typeof IntersectionObserverEntry === 'function' && 'isVisible' in IntersectionObserverEntry.prototype;
let armed = false; // the buttons have been fully visible for long enough
let visibleNow = false; // the browser says the buttons are fully visible and uncovered right now (display only)
let armTimer = null;
let confirmStarted = false; // no visibility check: the first click was made
let confirmReady = false; // ...and the short wait after it has passed
let confirmTimer = null;
let confirmExpiry = null;

/** What Accept says. Display only: it never decides whether Accept works. A disabled button always says why. */
function acceptLabel() {
  if (confirmStarted) return 'Click again to confirm';
  if (busy || shownId === null) return ACCEPT_LABEL;
  if (!previewVisible) return 'Accept unavailable: the preview cannot be shown';
  if (hasVisibilityCheck && !armed) {
    return visibleNow ? 'Accept available in ' + Math.round(SETTLE_MS / 1000) + 's' : 'Waiting until this page is fully visible...';
  }
  return ACCEPT_LABEL;
}

function syncButtons() {
  el.accept.disabled = busy || !previewVisible || (hasVisibilityCheck && !armed);
  el.reject.disabled = busy; // rejecting is the safe choice: it is never held back
  el.accept.textContent = acceptLabel();
}

function onSight(entries) {
  const entry = entries[entries.length - 1];
  const fullyVisible = entry.isVisible === true && entry.intersectionRatio >= 0.99;
  visibleNow = fullyVisible;
  if (fullyVisible) {
    if (!armed && !armTimer) {
      armTimer = setTimeout(() => {
        armTimer = null;
        armed = true;
        syncButtons();
      }, SETTLE_MS);
    }
    syncButtons();
  } else {
    armed = false;
    if (armTimer) clearTimeout(armTimer);
    armTimer = null;
    syncButtons();
  }
}

if (hasVisibilityCheck) {
  new IntersectionObserver(onSight, { threshold: [0, 0.5, 1], trackVisibility: true, delay: 200 }).observe(el.actions);
}

function resetConfirm() {
  confirmStarted = false;
  confirmReady = false;
  if (confirmTimer) clearTimeout(confirmTimer);
  if (confirmExpiry) clearTimeout(confirmExpiry);
  confirmTimer = null;
  confirmExpiry = null;
  syncButtons();
}

/** True when Accept may go ahead now. Without the visibility check it needs a second, confirming click. */
function acceptAllowed() {
  if (busy || !previewVisible) return false;
  if (hasVisibilityCheck) return armed;
  if (!confirmStarted) {
    confirmStarted = true;
    confirmTimer = setTimeout(() => { confirmReady = true; }, SETTLE_MS);
    confirmExpiry = setTimeout(resetConfirm, CONFIRM_MS);
    syncButtons();
    return false;
  }
  return confirmReady;
}

// ---------- state ----------
function showReview(r) {
  closedSent = false;
  el.login.hidden = true;
  el.main.hidden = false;
  el.idle.hidden = true;
  const live = safeFrameUrl(r.liveUrl);
  if (live) liveOrigin = live.slice(0, -1);
  if (r.id === shownId) return; // the same change: do not reset the preview while it is being looked at
  shownId = r.id;
  el.title.textContent = r.summary;
  el.request.textContent = 'You asked: ' + r.request;
  el.expires.textContent = Number.isNaN(Date.parse(r.expiresAt)) ? '' : 'Decide before ' + new Date(r.expiresAt).toLocaleTimeString() + ', or it is discarded.';
  el.files.replaceChildren(...r.files.map((f) => {
    const li = document.createElement('li');
    li.textContent = f.status + ': ' + f.path;
    return li;
  }));
  showRisk(r.files);
  el.diff.textContent = r.diff;
  el.diffNote.textContent = r.truncated ? 'This change is large, so only the first part is shown.' : '';
  el.diffNote.hidden = !r.truncated;

  const preview = safeFrameUrl(r.previewUrl);
  if (live) loadFrame(el.live, live);
  if (preview) loadFrame(el.next, preview);
  previewVisible = Boolean(live && preview);
  el.range.value = '50';
  moveSlider();
  say(previewVisible ? '' : 'The preview address looks wrong, so it is not shown. You can only reject this change.', !previewVisible);
  busy = false;
  resetConfirm();
  syncButtons();
}

function showNothing() {
  if (shownId !== null) {
    shownId = null;
    el.live.src = 'about:blank'; // stop the old pages running inside this one
    el.next.src = 'about:blank';
  }
  previewVisible = false;
  el.idle.textContent = 'Nothing is waiting for review any more.';
  el.idle.hidden = false;
  syncButtons();
  if (!closedSent) {
    closedSent = true;
    tellParent('closed');
  }
}

async function check() {
  try {
    const r = await call('/review', 'GET');
    if (r.ok && r.body && r.body.review) showReview(r.body.review);
    else if (r.ok) showNothing();
  } catch (err) {
    if (err instanceof LoginNeeded) {
      el.login.hidden = false;
      el.main.hidden = true;
    }
  }
}

async function decide(path) {
  busy = true;
  syncButtons();
  say('Checking and putting it live, or discarding it. This can take a few seconds. Please wait...');
  let r;
  try {
    r = await call(path, 'POST');
  } catch {
    r = { ok: false, status: 401, body: { error: { message: 'Sign in to the recovery console first, then try again.' } } };
  }
  busy = false;
  resetConfirm();
  if (r.ok && r.body && r.body.version) {
    say('Done. Version ' + r.body.version.id + ' is live: ' + r.body.version.summary);
    closedSent = true;
    tellParent('accepted');
  } else if (r.ok && r.body && r.body.rejected) {
    say('The change was rejected and discarded. Your app was not changed.');
    closedSent = true;
    tellParent('closed');
  } else {
    say((r.body && r.body.error && r.body.error.message) || 'That did not work (error ' + r.status + '). Your app was not changed.', true);
  }
  syncButtons();
}

el.accept.addEventListener('click', () => {
  if (acceptAllowed()) decide('/review/accept');
});
el.reject.addEventListener('click', () => {
  if (!busy) decide('/review/reject');
});
el.hide.addEventListener('click', () => tellParent('hide'));

syncButtons();
check();
setInterval(check, 2000);
