// Evolv page loader. The supervisor adds a tag for this file to every page of your app. It does two things, and
// both show Evolv's OWN pages, served from the recovery console's address, in iframes your app's code cannot
// read or press:
//   - while a change waits for your approval, a full-screen review overlay (Accept / Reject)
//   - whenever there is something to undo or redo, a small button in the bottom-right corner (Undo / Redo)
// This script holds no key and makes no decisions. It only learns three yes/no flags from the supervisor.
(function () {
  'use strict';
  // Only in the top-level page. The live app shown inside the review page must not open a second overlay or bar.
  if (window.top !== window.self) return;
  if (window.__evolvReviewLoader) return;
  window.__evolvReviewLoader = true;

  var CONSOLE = '__CONSOLE_ORIGIN__';
  var FRAME_URL = CONSOLE + '/review-frame.html';
  var BAR_URL = CONSOLE + '/undo-frame.html';
  var SANDBOX = 'allow-scripts allow-same-origin allow-forms';
  var overlay = null;
  var frame = null;
  var pill = null;
  var bar = null;
  var reloading = false;

  function reload() {
    if (reloading) return;
    reloading = true;
    window.location.reload();
  }

  // ---------- the review overlay ----------
  function open() {
    if (overlay) return;
    overlay = document.createElement('div');
    var s = overlay.style;
    s.position = 'fixed';
    s.top = '0';
    s.left = '0';
    s.width = '100%';
    s.height = '100%';
    s.zIndex = '2147483647';
    s.background = '#ffffff';
    frame = document.createElement('iframe');
    frame.setAttribute('sandbox', SANDBOX);
    frame.setAttribute('title', 'Evolv: review a change before it goes live');
    frame.setAttribute('referrerpolicy', 'no-referrer');
    frame.style.width = '100%';
    frame.style.height = '100%';
    frame.style.border = '0';
    frame.src = FRAME_URL;
    overlay.appendChild(frame);
    document.body.appendChild(overlay);
    document.documentElement.style.overflow = 'hidden';
  }

  function close() {
    if (!overlay) return; // never touch the page when there is nothing of ours on it
    overlay.remove();
    if (pill) pill.remove();
    overlay = null;
    frame = null;
    pill = null;
    document.documentElement.style.overflow = '';
  }

  function hide() {
    if (!overlay) return;
    overlay.style.display = 'none';
    document.documentElement.style.overflow = '';
    if (!pill) {
      pill = document.createElement('button');
      pill.textContent = 'A change is waiting for your review';
      var p = pill.style;
      p.position = 'fixed';
      p.right = '16px';
      p.bottom = '16px';
      p.zIndex = '2147483647';
      p.padding = '10px 16px';
      p.font = '600 14px system-ui, sans-serif';
      p.background = '#1f3a6e';
      p.color = '#ffffff';
      p.border = '0';
      p.borderRadius = '8px';
      p.cursor = 'pointer';
      pill.addEventListener('click', function () {
        if (!overlay) return;
        overlay.style.display = '';
        pill.style.display = 'none';
        document.documentElement.style.overflow = 'hidden';
      });
      document.body.appendChild(pill);
    }
    pill.style.display = '';
  }

  // ---------- the undo and redo bar ----------
  function openBar() {
    if (bar) return;
    bar = document.createElement('iframe');
    bar.setAttribute('sandbox', SANDBOX);
    bar.setAttribute('title', 'Evolv: undo or redo the last change');
    bar.setAttribute('referrerpolicy', 'no-referrer');
    var b = bar.style;
    b.position = 'fixed';
    b.right = '12px'; // bottom-right corner
    b.bottom = '12px';
    b.width = '360px'; // the widest it may be, so the bar page can measure its buttons unsqueezed; it then asks to shrink to them
    b.height = '56px';
    b.zIndex = '2147483646'; // one below a review overlay
    b.border = '0';
    // No card of our own: only the button shows. A scheme the same as the bar page's keeps the frame see-through
    // even when the app page uses a dark colour scheme.
    b.colorScheme = 'normal';
    bar.src = BAR_URL;
    document.body.appendChild(bar);
  }

  function closeBar() {
    if (!bar) return;
    bar.remove();
    bar = null;
  }

  // ---------- messages ----------
  // Only our own frames may talk to us, only from the console origin, and each frame has its own small vocabulary.
  window.addEventListener('message', function (event) {
    if (event.origin !== CONSOLE) return;
    var data = event.data;
    if (!data || typeof data !== 'object') return;
    if (bar && event.source === bar.contentWindow) {
      var what = typeof data.evolvBar === 'string' ? data.evolvBar : '';
      if (what === 'reload') reload();
      else if (what === 'size') {
        var w = data.width;
        var h = data.height;
        if (typeof w === 'number' && isFinite(w) && w > 0) bar.style.width = Math.min(360, Math.max(40, Math.round(w))) + 'px';
        if (typeof h === 'number' && isFinite(h) && h > 0) bar.style.height = Math.min(220, Math.max(36, Math.round(h))) + 'px';
      }
      return;
    }
    if (overlay && frame && event.source === frame.contentWindow) {
      var ask = typeof data.evolvReview === 'string' ? data.evolvReview : '';
      if (ask === 'hide') hide();
      else if (ask === 'closed') close();
      else if (ask === 'accepted') {
        close();
        reload();
      }
    }
  });

  // ---------- the three flags ----------
  function check() {
    return fetch('/_evolv/api/review-pending', { cache: 'no-store' })
      .then(function (res) {
        return res.ok ? res.json() : null;
      })
      .then(function (body) {
        if (!body || typeof body !== 'object') return;
        if (body.pending === true) {
          open();
          closeBar(); // a review comes first
        } else {
          close();
          if (body.undoable === true || body.redoable === true) openBar();
          else closeBar();
        }
      })
      .catch(function () {
        /* the app or supervisor is restarting; try again at the next tick */
      });
  }

  check();
  setInterval(check, 2000);
})();
