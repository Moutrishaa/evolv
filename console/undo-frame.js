// The undo and redo bar: shown in a small iframe in the corner of the owner's app page (MVP PRD section 19).
// The AI-written app page contains none of this, so it cannot fake it or press its buttons.
// - The console key is read from this origin's storage, like the console does. It is never put in a URL.
// - Everything the server says is written as text, never as markup.
// - The buttons work only while the browser reports them fully visible and uncovered (clickjacking guard).
// - It may ask the page around it for only two things: reload, and a height for this frame.
const API = '/api';
const KEY_STORE = 'evolv_console_key';
const PARENT_ORIGIN = /^http:\/\/(127\.0\.0\.1|localhost):\d{1,5}$/;
const SETTLE_MS = 1000; // how long the buttons must stay visible before they can be used
const CONFIRM_MS = 8000; // without the visibility check: how long the "click again" stays valid

const el = {
  main: document.getElementById('uf-main'),
  login: document.getElementById('uf-login'),
  actions: document.getElementById('uf-actions'),
  undo: document.getElementById('uf-undo'),
  redo: document.getElementById('uf-redo'),
  message: document.getElementById('uf-message'),
};
const LABELS = { undo: 'Undo this change', redo: 'Redo' };

let history = null; // the last version list the server sent
let busy = false;
let lastSize = '';

class LoginNeeded extends Error {}

function currentKey() {
  let key = null;
  try { key = localStorage.getItem(KEY_STORE); } catch { /* storage unavailable */ }
  return typeof key === 'string' && /^[0-9a-f]{64}$/.test(key) ? key : null;
}

/** One request with the token. Returns { ok, status, body }; throws only LoginNeeded. */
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
/** Only the page that frames us, and only if it is a plain loopback address; never a wildcard. */
function parentOrigins() {
  const ancestor = typeof location === 'object' && location.ancestorOrigins && location.ancestorOrigins[0];
  return ancestor && PARENT_ORIGIN.test(ancestor) ? [ancestor] : [];
}

function tellParent(message) {
  const origins = parentOrigins();
  for (const origin of origins) window.parent.postMessage(message, origin);
  return origins.length > 0;
}

/** Asks for a frame exactly as big as what is showing, so the frame is just the button and covers nothing else. */
function fitHeight() {
  // The size of what is showing. The document itself is never smaller than the frame, so it cannot be used to shrink it.
  const height = Math.ceil((el.main && el.main.offsetHeight) || document.documentElement.scrollHeight);
  const width = Math.ceil((el.main && el.main.offsetWidth) || 0);
  if (!Number.isFinite(height) || height <= 0) return;
  const key = height + 'x' + width;
  if (key === lastSize) return;
  lastSize = key;
  tellParent({ evolvBar: 'size', height, ...(Number.isFinite(width) && width > 0 ? { width } : {}) });
}

function say(text, problem) {
  el.message.textContent = text;
  el.message.hidden = !text;
  el.message.className = problem ? 'problem' : '';
  fitHeight();
}

// ---------- the clickjacking guard ----------
// A hostile page could float an invisible copy of this bar over its own fake button. So the buttons work only
// while the browser says they are fully on screen and not covered (IntersectionObserver v2), for a second.
const hasVisibilityCheck =
  typeof IntersectionObserver === 'function' && typeof IntersectionObserverEntry === 'function' && 'isVisible' in IntersectionObserverEntry.prototype;
let armed = false;
let armTimer = null;
let confirmFor = null; // no visibility check: which button was clicked once
let confirmReady = false;
let confirmTimer = null;
let confirmExpiry = null;

function syncButtons() {
  for (const which of ['undo', 'redo']) {
    el[which].disabled = busy || (hasVisibilityCheck && !armed);
    el[which].textContent = confirmFor === which ? 'Click again to confirm' : LABELS[which];
  }
}

function onSight(entries) {
  const entry = entries[entries.length - 1];
  const fullyVisible = entry.isVisible === true && entry.intersectionRatio >= 0.99;
  if (fullyVisible) {
    if (!armed && !armTimer) {
      armTimer = setTimeout(() => {
        armTimer = null;
        armed = true;
        syncButtons();
      }, SETTLE_MS);
    }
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
  confirmFor = null;
  confirmReady = false;
  if (confirmTimer) clearTimeout(confirmTimer);
  if (confirmExpiry) clearTimeout(confirmExpiry);
  confirmTimer = null;
  confirmExpiry = null;
  syncButtons();
}

/** True when this button may go ahead now. Without the visibility check it needs a second, confirming click. */
function allowed(which) {
  if (busy) return false;
  if (hasVisibilityCheck) return armed;
  if (confirmFor !== which) {
    resetConfirm();
    confirmFor = which;
    confirmTimer = setTimeout(() => { confirmReady = true; }, SETTLE_MS);
    confirmExpiry = setTimeout(resetConfirm, CONFIRM_MS);
    syncButtons();
    return false;
  }
  return confirmReady;
}

// ---------- what to offer ----------
function summaryOf(h, id) {
  const v = Array.isArray(h.versions) ? h.versions.find((x) => x.id === id) : null;
  return v && typeof v.summary === 'string' ? v.summary : '';
}

function render(h) {
  history = h;
  el.login.hidden = true;
  const undoable = Number.isInteger(h.undoable) ? h.undoable : null;
  const redoable = Number.isInteger(h.redoable) ? h.redoable : null;
  el.undo.hidden = undoable === null;
  el.redo.hidden = redoable === null;
  el.undo.title = undoable === null ? '' : 'Removes this change and goes back to how your app was before it: ' + summaryOf(h, undoable);
  el.redo.title = redoable === null ? '' : 'Brings back the change you just undid: ' + summaryOf(h, redoable);
  syncButtons();
  fitHeight();
}

async function check() {
  try {
    const r = await call('/versions', 'GET');
    if (r.ok && r.body) render(r.body);
  } catch (err) {
    if (err instanceof LoginNeeded) {
      el.login.hidden = false;
      el.undo.hidden = true;
      el.redo.hidden = true;
      fitHeight();
    }
  }
}

async function run(path) {
  busy = true;
  syncButtons();
  say('Checking the earlier version, then putting it live. This can take a few seconds. Please wait...');
  let r;
  try {
    r = await call(path, 'POST');
  } catch {
    r = { ok: false, status: 401, body: { error: { message: 'Sign in to the recovery console first, then try again.' } } };
  }
  busy = false;
  resetConfirm();
  if (r.ok && r.body && r.body.version) {
    const reloading = tellParent({ evolvBar: 'reload' });
    say('Done. Version ' + r.body.version.id + ' is live.' + (reloading ? ' Reloading...' : ' Reload this page to see it.'));
  } else {
    say((r.body && r.body.error && r.body.error.message) || 'That did not work (error ' + r.status + '). Your app was not changed.', true);
  }
  syncButtons();
}

el.undo.addEventListener('click', () => {
  if (allowed('undo')) run('/versions/undo');
});
el.redo.addEventListener('click', () => {
  if (allowed('redo')) run('/versions/redo');
});

syncButtons();
check();
setInterval(check, 2000);
