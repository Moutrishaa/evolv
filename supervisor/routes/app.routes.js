// APP origin (PORT): app pages live here. /_evolv/api offers ONLY submit a change, cancel a change
// and read its progress. Undo, restore, reset, history, status and logs do not exist on this port.
import { SAFE_METHODS } from '../constants/http.js';
import { APP_ID_RE } from '../constants/patterns.js';
import { fail, failFrom, send, sendJson, respond, readJsonBody, hostsFor, originsFor, originAllowed, decodePath, isConsolePath } from '../middleware/http.js';
import { matchRoute } from './router.js';

/**
 * App origin: /_evolv sends the browser to the console origin, and the three routes app pages may use.
 * @param {{ port: number, consolePort: number, routes: import('./router.js').Routes,
 *   reviewLoader?: string, getFlags?: () => Promise<{ pending: boolean, undoable: boolean, redoable: boolean }> }} o
 *   routes are the ONLY routes served under /_evolv/api (submit, cancel, events)
 *   reviewLoader: the supervisor-owned script served at /_evolv/review.js, plus a read-only
 *   GET /_evolv/api/review-pending that answers only { pending, undoable, redoable }, three yes/no flags
 *   (MVP PRD sections 18 and 19). These two are the only additions.
 */
export function createAppApi({ port, consolePort, routes, reviewLoader, getFlags = async () => ({ pending: false, undoable: false, redoable: false }) }) {
  const hosts = hostsFor(port);
  const origins = originsFor(port);
  // Where /_evolv leads. Built once from the configured console port only, never from anything in a request.
  const consoleUrl = `http://127.0.0.1:${consolePort}/`;

  return {
    /** @param {import('node:http').IncomingMessage} req @param {import('node:http').ServerResponse} res */
    async handle(req, res) {
      try {
        if (!hosts.has(String(req.headers.host ?? '').toLowerCase())) return fail(res, 403, 'forbidden', 'Unexpected Host header.');
        const method = req.method ?? 'GET';
        if (method === 'OPTIONS') return fail(res, 403, 'forbidden', 'Cross-origin requests are not allowed.');
        const raw = new URL(req.url ?? '/', 'http://x').pathname;

        if ((raw === '/_evolv' || raw === '/_evolv/') && SAFE_METHODS.has(method)) {
          // No page in between: a temporary redirect (the console port is configurable), never cached.
          return send(res, 302, { Location: consoleUrl, 'Cache-Control': 'no-store' });
        }

        // Review mode: the loader script, and a yes/no flag. Exact spelling, read-only, nothing about the change itself.
        if (reviewLoader !== undefined && raw === '/_evolv/review.js' && SAFE_METHODS.has(method)) {
          return send(res, 200, { 'Content-Type': 'text/javascript; charset=utf-8' }, method === 'HEAD' ? undefined : reviewLoader);
        }
        if (reviewLoader !== undefined && raw === '/_evolv/api/review-pending' && SAFE_METHODS.has(method)) {
          if (!originAllowed(req, origins)) return fail(res, 403, 'forbidden', 'Origin not allowed.');
          const f = await getFlags();
          return sendJson(res, 200, { pending: f.pending === true, undoable: f.undoable === true, redoable: f.redoable === true }); // booleans only, whatever getFlags returns
        }

        // Canonical spelling only. Anything else under /_evolv is a 404.
        if (raw.startsWith('/_evolv/api/')) {
          if (!originAllowed(req, origins)) return fail(res, 403, 'forbidden', 'Origin not allowed.');
          const rel = decodePath(raw.slice('/_evolv/api'.length));
          const hit = rel === null ? null : matchRoute(routes, method, rel, APP_ID_RE);
          if (!hit) return fail(res, 404, 'not_found', 'No such API route.');
          const result = await hit.handler(req, { params: hit.params, readJson: () => readJsonBody(req) });
          return respond(req, res, result);
        }
        return fail(res, 404, 'not_found', 'Not found.');
      } catch (err) {
        failFrom(err, res);
      }
    },
  };
}

/**
 * Front door of the app port: anything that could mean /_evolv goes to the app API,
 * everything else to the proxy.
 * @param {{ appApi: { handle: Function }, proxy: { handle: Function } }} o
 */
export function createFrontHandler({ appApi, proxy }) {
  return (/** @type {any} */ req, /** @type {any} */ res) => {
    if (isConsolePath(req.url ?? '/')) void appApi.handle(req, res);
    else proxy.handle(req, res);
  };
}
