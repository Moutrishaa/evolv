// Reverse proxy from the supervisor to the sandboxed app on 127.0.0.1.
//
// With `injectTag` (review mode, MVP PRD section 18) the proxy adds that one tag to the app's plain
// HTML pages, so the review overlay can appear on the page the owner is looking at. Everything else
// goes through untouched: other content types, errors, redirects, HEAD and POST answers, compressed
// answers, and pages over 2 MB.
import http from 'node:http';
import { HOP_BY_HOP } from '../constants/http.js';
import { appDownPage } from '../views/html.js';

/** The largest HTML page the proxy will hold in memory to add the tag to. */
const INJECT_CAP = 2 * 1024 * 1024;

/**
 * Puts the tag before the last </body>, or at the end if there is none. Works on raw bytes (as latin1,
 * which is lossless) so a page in any 8-bit encoding keeps its exact bytes.
 * @param {Buffer} body @param {string} tag
 */
function withTag(body, tag) {
  const text = body.toString('latin1');
  if (text.includes(tag)) return body;
  let at = text.length;
  for (const m of text.matchAll(/<\/body\s*>/gi)) at = m.index;
  return Buffer.from(text.slice(0, at) + tag + text.slice(at), 'latin1');
}

/**
 * @param {{ getPort: () => number, injectTag?: string }} o
 */
export function createProxy({ getPort, injectTag }) {
  return {
    /** @param {http.IncomingMessage} req @param {http.ServerResponse} res */
    handle(req, res) {
      /** @type {http.OutgoingHttpHeaders} */
      const headers = {};
      for (const [k, v] of Object.entries(req.headers)) if (!HOP_BY_HOP.has(k)) headers[k] = v;
      headers.host = `127.0.0.1:${getPort()}`;
      if (injectTag) headers['accept-encoding'] = 'identity'; // so a page can be read and changed

      const bad = () => {
        if (res.headersSent) return res.destroy();
        res.writeHead(502, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(appDownPage);
      };

      const upstream = http.request(
        { host: '127.0.0.1', port: getPort(), method: req.method, path: req.url, headers },
        (up) => {
          /** @type {http.OutgoingHttpHeaders} */
          const out = {};
          for (const [k, v] of Object.entries(up.headers)) if (!HOP_BY_HOP.has(k)) out[k] = v;

          const type = String(up.headers['content-type'] ?? '');
          const declared = up.headers['content-length'] === undefined ? 0 : Number(up.headers['content-length']);
          const eligible =
            Boolean(injectTag) &&
            req.method === 'GET' &&
            up.statusCode === 200 &&
            /^text\/html/i.test(type) &&
            !/utf-?16/i.test(type) &&
            !up.headers['content-encoding'] &&
            !up.headers['content-range'] &&
            !(declared > INJECT_CAP);
          if (!eligible) {
            res.writeHead(up.statusCode ?? 502, out);
            up.pipe(res);
            return;
          }

          // Hold the page until it is complete, then add the tag. A page that turns out to be too big is let through as it is.
          /** @type {Buffer[]} */
          let held = [];
          let size = 0;
          let passthrough = false;
          up.on('data', (chunk) => {
            if (passthrough) {
              if (!res.write(chunk)) {
                up.pause();
                res.once('drain', () => up.resume());
              }
              return;
            }
            size += chunk.length;
            if (size > INJECT_CAP) {
              passthrough = true;
              res.writeHead(200, out);
              for (const c of held) res.write(c);
              held = [];
              res.write(chunk);
              return;
            }
            held.push(chunk);
          });
          up.on('end', () => {
            if (passthrough) return void res.end();
            const page = withTag(Buffer.concat(held), /** @type {string} */ (injectTag));
            delete out['content-length'];
            delete out['content-md5'];
            out['content-length'] = String(page.length);
            res.writeHead(200, out);
            res.end(page);
          });
          up.on('close', () => {
            if (!up.complete) bad(); // the app hung up in the middle of the page
          });
          up.on('error', bad);
        },
      );
      upstream.on('error', bad);
      res.on('close', () => upstream.destroy());
      req.pipe(upstream);
    },
  };
}
