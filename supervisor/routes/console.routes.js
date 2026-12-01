// CONSOLE origin (CONSOLE_PORT): the recovery console UI and the full API.
// Every /api call needs "Authorization: Bearer <key>" plus a strict Origin check.
// There are no cookies. The page never proxies to the app.
import fs from 'node:fs';
import path from 'node:path';
import { bearerMatches } from '../middleware/auth.js';
import { SAFE_METHODS, CONSOLE_FILES, REVIEW_FRAME_FILES, UNDO_FRAME_FILES, SECURITY_HEADERS } from '../constants/http.js';
import { PARAM_RE } from '../constants/patterns.js';
import { fail, failFrom, send, respond, readJsonBody, hostsFor, originsFor, originAllowed, decodePath, withFrameSrc, reviewFrameCsp, barFrameCsp } from '../middleware/http.js';
import { matchRoute } from './router.js';
import { withBanner } from '../views/html.js';

/**
 * @param {{ port: number, consoleDir: string, key: string, routes: import('./router.js').Routes, banner?: string, frameOrigins?: string[],
 *   reviewFrame?: { ancestors: string[], frameSrc: string[] }, barFrame?: { ancestors: string[] } }} o
 *   frameOrigins: the only origins the console PAGE may frame (the live app and the preview, when review mode is on).
 *   reviewFrame: when review mode is on, the review page (shown inside the owner's app page) is served too. It may be
 *   framed only by `ancestors` (the app origin) and may frame only `frameSrc` (the live app and the preview).
 */
export function createConsoleApi({ port, consoleDir, key, routes, banner, frameOrigins = [], reviewFrame, barFrame }) {
  const hosts = hostsFor(port);
  const origins = originsFor(port);
  const pageCsp = withFrameSrc(SECURITY_HEADERS['Content-Security-Policy'], frameOrigins); // the HTML page only; every other answer keeps the strict policy
  const reviewPageCsp = reviewFrame ? reviewFrameCsp(reviewFrame) : null;
  const barPageCsp = barFrame ? barFrameCsp(barFrame) : null; // the undo and redo bar: framable by the app origin only
  return {
    /** @param {import('node:http').IncomingMessage} req @param {import('node:http').ServerResponse} res */
    async handle(req, res) {
      try {
        if (!hosts.has(String(req.headers.host ?? '').toLowerCase())) return fail(res, 403, 'forbidden', 'Unexpected Host header.');
        const method = req.method ?? 'GET';
        if (method === 'OPTIONS') return fail(res, 403, 'forbidden', 'Cross-origin requests are not allowed.');
        const pathname = decodePath(new URL(req.url ?? '/', 'http://x').pathname);
        if (pathname === null) return fail(res, 400, 'invalid_request', 'Bad path.');

        if (pathname === '/api' || pathname.startsWith('/api/')) {
          if (!bearerMatches(req.headers.authorization, key)) return fail(res, 401, 'unauthorized', 'A valid console token is required.');
          if (!originAllowed(req, origins)) return fail(res, 403, 'forbidden', 'Origin not allowed.');
          const hit = matchRoute(routes, method, pathname.slice('/api'.length), PARAM_RE);
          if (!hit) return fail(res, 404, 'not_found', 'No such API route.');
          const result = await hit.handler(req, { params: hit.params, readJson: () => readJsonBody(req) });
          return respond(req, res, result);
        }

        if (!SAFE_METHODS.has(method)) return fail(res, 404, 'not_found', 'Not found.');
        const name = pathname.replace(/^\//, '');
        const entry = Object.hasOwn(CONSOLE_FILES, name)
          ? CONSOLE_FILES[/** @type {keyof typeof CONSOLE_FILES} */ (name)]
          : reviewFrame && Object.hasOwn(REVIEW_FRAME_FILES, name) // the review page exists only when review mode is on
            ? REVIEW_FRAME_FILES[/** @type {keyof typeof REVIEW_FRAME_FILES} */ (name)]
            : barFrame && Object.hasOwn(UNDO_FRAME_FILES, name)
              ? UNDO_FRAME_FILES[/** @type {keyof typeof UNDO_FRAME_FILES} */ (name)]
              : null;
        if (!entry) return fail(res, 404, 'not_found', 'Not found.');
        let body = fs.readFileSync(path.join(consoleDir, entry[0]));
        if (banner && entry[0] === 'index.html') body = Buffer.from(withBanner(body.toString('utf8'), banner));
        /** @type {Record<string, string|null>} */
        let headers = { 'Content-Type': entry[1] };
        if (entry[0] === 'index.html') headers['Content-Security-Policy'] = pageCsp;
        // The review page is the ONE page the app origin may frame. X-Frame-Options cannot name an origin, so it is
        // dropped for this page and frame-ancestors (in its policy) does the job. Its script and stylesheet stay un-framable.
        if (entry[0] === 'review-frame.html') headers = { ...headers, 'Content-Security-Policy': /** @type {string} */ (reviewPageCsp), 'X-Frame-Options': null };
        if (entry[0] === 'undo-frame.html') headers = { ...headers, 'Content-Security-Policy': /** @type {string} */ (barPageCsp), 'X-Frame-Options': null };
        return send(res, 200, headers, method === 'HEAD' ? undefined : body);
      } catch (err) {
        failFrom(err, res);
      }
    },
  };
}
