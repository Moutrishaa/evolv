// Builds the review loader the supervisor serves at /_evolv/review.js. The script lives in supervisor/assets/,
// which the AI cannot read or edit; only the console address is filled in, and only if it is a plain
// http://127.0.0.1:<port>, so nothing else can ever end up inside the script.
import fs from 'node:fs';
import path from 'node:path';

const CONSOLE_ORIGIN = /^http:\/\/127\.0\.0\.1:(\d{1,5})$/;

/** @param {{ consoleOrigin: unknown }} o */
export function buildReviewLoader({ consoleOrigin }) {
  const m = typeof consoleOrigin === 'string' ? CONSOLE_ORIGIN.exec(consoleOrigin) : null;
  const port = m ? Number(m[1]) : 0;
  if (!m || port < 1 || port > 65535) throw new Error('The review loader needs the console address as http://127.0.0.1:<port>.');
  const template = fs.readFileSync(path.join(import.meta.dirname, '..', 'assets', 'review-loader.js'), 'utf8');
  return template.replace('__CONSOLE_ORIGIN__', () => /** @type {string} */ (consoleOrigin));
}
