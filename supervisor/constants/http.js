// HTTP: security headers, allowed methods, the only console files that may be served, proxy header rules.
// Constants only: no imports, no logic.

export const SAFE_METHODS = new Set(['GET', 'HEAD']);

/** The only console files that can ever be served. */
export const CONSOLE_FILES = {
  '': ['index.html', 'text/html; charset=utf-8'],
  'index.html': ['index.html', 'text/html; charset=utf-8'],
  'console.js': ['console.js', 'text/javascript; charset=utf-8'],
  'console.css': ['console.css', 'text/css; charset=utf-8'],
  'models.js': ['models.js', 'text/javascript; charset=utf-8'], // the Models tab (MVP PRD section 20)
  'ask.js': ['ask.js', 'text/javascript; charset=utf-8'], // the Ask about a project tab (MVP PRD section 23)
};

/** The review page shown inside the owner's app page (MVP PRD section 18). Served only when review mode is on. */
export const REVIEW_FRAME_FILES = {
  'review-frame.html': ['review-frame.html', 'text/html; charset=utf-8'],
  'review-frame.js': ['review-frame.js', 'text/javascript; charset=utf-8'],
  'review-frame.css': ['review-frame.css', 'text/css; charset=utf-8'],
};

/** The undo and redo bar shown in the corner of the owner's app page (MVP PRD section 19). Served whatever review mode says. */
export const UNDO_FRAME_FILES = {
  'undo-frame.html': ['undo-frame.html', 'text/html; charset=utf-8'],
  'undo-frame.js': ['undo-frame.js', 'text/javascript; charset=utf-8'],
  'undo-frame.css': ['undo-frame.css', 'text/css; charset=utf-8'],
};

/** The one tag the proxy adds to the app's HTML pages when review mode is on. */
export const REVIEW_TAG = '<script src="/_evolv/review.js"></script>';

export const SECURITY_HEADERS = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Referrer-Policy': 'no-referrer',
  'X-Evolv-Supervisor': '1',
};

export const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade',
]);
