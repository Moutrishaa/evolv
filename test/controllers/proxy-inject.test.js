// The proxy adds one <script> tag to the app's HTML pages (MVP PRD section 18) and must otherwise be invisible:
// everything that is not a plain 200 HTML page goes through byte for byte.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import { createProxy } from '../../supervisor/controllers/proxy.controller.js';
import { REVIEW_TAG } from '../../supervisor/constants/http.js';
import { getFreePort } from '../../test-fixtures/helpers/helpers.js';

let upstream, upstreamPort, front, frontPort;
let seenRequestHeaders = null;
const BIG = Buffer.from(`<!doctype html><html><body>${'x'.repeat(2 * 1024 * 1024 + 10)}</body></html>`);
const GZIPPED = zlib.gzipSync('<html><body>zipped</body></html>');
const LATIN1 = Buffer.concat([Buffer.from('<html><body>caf'), Buffer.from([0xe9]), Buffer.from('</body></html>')]);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x3c, 0x2f, 0x62, 0x6f, 0x64, 0x79, 0x3e]); // contains the bytes of "</body>"

/** [content-type, body, status, extra headers] per path. */
const PAGES = {
  '/page': ['text/html; charset=utf-8', '<!doctype html><html><body><h1>Hi</h1></body></html>'],
  '/upper': ['text/html', '<HTML><BODY>shout</BODY></HTML>'],
  '/nobody': ['text/html', '<h1>fragment with no body tag</h1>'],
  '/two': ['text/html', '<body>a</body><script>var s = "</body>";</script></body>'],
  '/unicode': ['text/html; charset=utf-8', '<body>café ☃ 😀</body>'],
  '/latin1': ['text/html; charset=iso-8859-1', LATIN1],
  '/already': ['text/html', `<body>hi ${REVIEW_TAG}</body>`],
  '/json': ['application/json', '{"html":"<body></body>"}'],
  '/css': ['text/css', 'body{color:red}'],
  '/js': ['text/javascript', 'document.write("</body>")'],
  '/png': ['image/png', PNG],
  '/missing': ['text/html', '<body>not found</body>', 404],
  '/error': ['text/html', '<body>boom</body>', 500],
  '/redirect': ['text/html', '<body>moved</body>', 302, { Location: '/page' }],
  '/gzip': ['text/html', GZIPPED, 200, { 'Content-Encoding': 'gzip' }],
  '/big': ['text/html', BIG],
};

before(async () => {
  upstreamPort = await getFreePort();
  upstream = http.createServer((req, res) => {
    seenRequestHeaders = req.headers;
    if (req.url === '/chunked') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.write('<html><bo');
      setTimeout(() => {
        res.write('dy>chunked</bo');
        setTimeout(() => res.end('dy></html>'), 10);
      }, 10);
      return;
    }
    if (req.url === '/drops') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.write('<html><body>half');
      setTimeout(() => res.destroy(), 20);
      return;
    }
    const page = PAGES[req.url.split('?')[0]];
    if (!page) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('nope');
    }
    const [type, body, status = 200, extra = {}] = page;
    res.writeHead(status, { 'Content-Type': type, 'Content-Length': Buffer.byteLength(body), ...extra });
    if (req.method === 'HEAD') return res.end();
    res.end(body);
  });
  await new Promise((r) => upstream.listen(upstreamPort, '127.0.0.1', r));
  frontPort = await getFreePort();
  const proxy = createProxy({ getPort: () => upstreamPort, injectTag: REVIEW_TAG });
  front = http.createServer((req, res) => proxy.handle(req, res));
  await new Promise((r) => front.listen(frontPort, '127.0.0.1', r));
});
after(async () => {
  front.closeAllConnections();
  await new Promise((r) => front.close(r));
  await new Promise((r) => upstream.close(r));
});

/** Raw GET that keeps the body as bytes. */
function get(p, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: frontPort, path: p, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, raw: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
}
const text = (r) => r.raw.toString('utf8');
const original = (p) => {
  const body = PAGES[p][1];
  return Buffer.isBuffer(body) ? body : Buffer.from(body);
};

test('the tag is one fixed script that loads the supervisor-owned loader from this same origin', () => {
  assert.equal(REVIEW_TAG, '<script src="/_evolv/review.js"></script>');
});

test('an HTML page gets the tag just before </body>, and Content-Length is corrected', async () => {
  const r = await get('/page');
  assert.equal(r.status, 200);
  assert.equal(text(r), `<!doctype html><html><body><h1>Hi</h1>${REVIEW_TAG}</body></html>`);
  assert.equal(Number(r.headers['content-length']), r.raw.length);
  assert.match(r.headers['content-type'], /text\/html/);
});

test('</BODY> in capitals is found; a fragment with no body tag gets the tag at the end', async () => {
  assert.equal(text(await get('/upper')), `<HTML><BODY>shout${REVIEW_TAG}</BODY></HTML>`);
  assert.equal(text(await get('/nobody')), `<h1>fragment with no body tag</h1>${REVIEW_TAG}`);
});

test('the LAST </body> is used, so a script that mentions "</body>" is not cut in half', async () => {
  const r = await get('/two');
  assert.equal(text(r), `<body>a</body><script>var s = "</body>";</script>${REVIEW_TAG}</body>`);
});

test('multi-byte text survives, and Content-Length counts bytes, not characters', async () => {
  const r = await get('/unicode');
  assert.equal(text(r), `<body>café ☃ 😀${REVIEW_TAG}</body>`);
  assert.equal(Number(r.headers['content-length']), r.raw.length);
});

test('a page in another 8-bit encoding keeps its exact bytes', async () => {
  const r = await get('/latin1');
  const expected = Buffer.concat([Buffer.from('<html><body>caf'), Buffer.from([0xe9]), Buffer.from(`${REVIEW_TAG}</body></html>`)]);
  assert.ok(r.raw.equals(expected));
});

test('chunked HTML (no Content-Length) is injected too, even when </body> is split across chunks', async () => {
  const r = await get('/chunked');
  assert.equal(text(r), `<html><body>chunked${REVIEW_TAG}</body></html>`);
  assert.equal(Number(r.headers['content-length']), r.raw.length);
  assert.equal(r.headers['transfer-encoding'], undefined);
});

test('a page that already has the tag is not injected twice', async () => {
  const r = await get('/already');
  assert.equal(text(r).split(REVIEW_TAG).length - 1, 1);
});

test('everything that is not a plain HTML page passes through byte for byte', async () => {
  for (const p of ['/json', '/css', '/js', '/png']) {
    const r = await get(p);
    assert.equal(r.status, 200, p);
    assert.ok(r.raw.equals(original(p)), `${p} was changed`);
    assert.equal(Number(r.headers['content-length']), original(p).length, p);
  }
});

test('error pages, redirects and missing pages are left alone', async () => {
  for (const [p, status] of [['/missing', 404], ['/error', 500], ['/redirect', 302]]) {
    const r = await get(p);
    assert.equal(r.status, status, p);
    assert.ok(r.raw.equals(original(p)), `${p} was changed`);
  }
  assert.equal((await get('/redirect')).headers.location, '/page');
});

test('HEAD requests, and POSTs that answer with HTML, are left alone', async () => {
  const head = await get('/page', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.raw.length, 0);
  assert.equal(Number(head.headers['content-length']), original('/page').length, 'the HEAD length still matches what GET would have sent upstream');
  const post = await get('/page', { method: 'POST' });
  assert.ok(post.raw.equals(original('/page')));
});

test('a compressed answer is never touched, and the app is asked for plain content', async () => {
  const r = await get('/gzip', { headers: { 'Accept-Encoding': 'gzip, br' } });
  assert.ok(r.raw.equals(GZIPPED), 'compressed bytes pass through unchanged');
  assert.equal(r.headers['content-encoding'], 'gzip');
  await get('/page', { headers: { 'Accept-Encoding': 'gzip, br' } });
  assert.equal(seenRequestHeaders['accept-encoding'], 'identity', 'so that injecting is possible');
});

test('HTML over 2 MB is streamed through untouched', async () => {
  const r = await get('/big');
  assert.equal(r.status, 200);
  assert.equal(r.raw.length, BIG.length);
  assert.ok(r.raw.equals(BIG));
});

test('a connection that drops mid-page does not hang the proxy or crash it', async () => {
  await get('/drops').catch(() => {});
  const r = await get('/page'); // still serving
  assert.equal(r.status, 200);
});

test('without an injectTag the proxy changes nothing (as before)', async () => {
  const port = await getFreePort();
  const plain = http.createServer((req, res) => createProxy({ getPort: () => upstreamPort }).handle(req, res));
  await new Promise((r) => plain.listen(port, '127.0.0.1', r));
  try {
    const r = await new Promise((resolve) => http.get({ host: '127.0.0.1', port, path: '/page' }, (res) => { const c = []; res.on('data', (d) => c.push(d)); res.on('end', () => resolve(Buffer.concat(c))); }));
    assert.ok(r.equals(original('/page')));
  } finally {
    plain.closeAllConnections();
    await new Promise((r) => plain.close(r));
  }
});
