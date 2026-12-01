// Review on the app page, end to end (MVP PRD section 18): a real supervisor, real sandboxed app and preview.
// The proxy adds the loader tag to the app's pages, the loader and a pending flag are served on the app
// origin, and the review page may be framed by the app origin and by nobody else.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startEnv, changeScript } from '../../test-fixtures/helpers/env.js';
import { request, waitFor, ROOT } from '../../test-fixtures/helpers/helpers.js';
import { REVIEW_TAG } from '../../supervisor/constants/http.js';
import { buildReviewLoader } from '../../supervisor/views/review-loader.js';

const NAVY_CSS = fs.readFileSync(path.join(ROOT, 'seed', 'public', 'style.css'), 'utf8').replace('#6366f1', '#000080');
const NAVY = () => changeScript({ 'public/style.css': NAVY_CSS }, 'Made the page navy.');
const JSON_HEADERS = { 'Content-Type': 'application/json' };
const call = (env, method, p, { origin = env.cbase } = {}) =>
  request(`${env.cbase}/api${p}`, { method, headers: { ...env.auth, ...(method === 'GET' ? {} : { ...JSON_HEADERS, Origin: origin }) }, ...(method === 'GET' ? {} : { body: '{}' }) });
const json = (r) => JSON.parse(r.body);
const pending = (env) => request(`${env.base}/_evolv/api/review-pending`).then((r) => json(r));
const count = (s, sub) => s.split(sub).length - 1;

async function submitAndWait(env) {
  const res = await env.submit('Make it navy');
  assert.equal(res.status, 202, res.body);
  return waitFor(async () => json(await call(env, 'GET', '/review')).review, { timeout: 30000, what: 'review' });
}

test('every HTML page of the app carries the loader tag exactly once; other files are untouched', async () => {
  const env = await startEnv({ review: true });
  try {
    const home = await request(`${env.base}/`);
    assert.equal(home.status, 200);
    assert.equal(count(home.body, REVIEW_TAG), 1);
    assert.ok(home.body.indexOf(REVIEW_TAG) < home.body.lastIndexOf('</body>'), 'before </body>');
    assert.match(home.body, /<a[^>]+href="\/_evolv"/, 'the recovery link is still there');
    assert.equal(Number(home.headers['content-length']), Buffer.byteLength(home.body));

    const seedCss = fs.readFileSync(path.join(ROOT, 'seed', 'public', 'style.css'), 'utf8');
    assert.equal((await request(`${env.base}/style.css`)).body, seedCss, 'a stylesheet is not touched');
    assert.equal(count((await request(`${env.base}/health`)).body, REVIEW_TAG), 0);

    // The verifier and the preview talk to the app directly, never through the proxy: no tag there.
    const direct = await request(`http://127.0.0.1:${env.appPort}/`);
    assert.equal(count(direct.body, REVIEW_TAG), 0);
  } finally {
    await env.close();
  }
});

test('the loader is served from the app origin, built for this console port, read-only', async () => {
  const env = await startEnv({ review: true });
  try {
    const res = await request(`${env.base}/_evolv/review.js`);
    assert.equal(res.status, 200);
    assert.match(res.headers['content-type'], /javascript/);
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.equal(res.body, buildReviewLoader({ consoleOrigin: `http://127.0.0.1:${env.consolePort}` }));
    assert.ok(res.body.includes(`http://127.0.0.1:${env.consolePort}`) && res.body.includes('/review-frame.html'));
    assert.equal((await request(`${env.base}/_evolv/review.js`, { method: 'HEAD' })).status, 200);
    for (const [m, p] of [['POST', '/_evolv/review.js'], ['PUT', '/_evolv/review.js'], ['GET', '/_evolv/review.js/x'], ['GET', '/_EVOLV/review.js'], ['GET', '/_evolv//review.js'], ['GET', '/_evolv/review.json'], ['GET', '/_evolv/review.js.map']]) {
      const r = await request(`${env.base}${p}`, { method: m, headers: m === 'GET' ? {} : { ...JSON_HEADERS, Origin: env.base }, ...(m === 'GET' ? {} : { body: '{}' }) });
      assert.equal(r.status, 404, `${m} ${p}`);
    }
  } finally {
    await env.close();
  }
});

test('the pending flag says only yes or no: never an id, a summary or a file', async () => {
  const env = await startEnv({ script: NAVY(), review: true });
  try {
    const idle = await request(`${env.base}/_evolv/api/review-pending`);
    assert.equal(idle.status, 200);
    assert.deepEqual(json(idle), { pending: false, undoable: false, redoable: false });
    const review = await submitAndWait(env);
    const now = await request(`${env.base}/_evolv/api/review-pending`);
    assert.deepEqual(json(now), { pending: true, undoable: false, redoable: false }, 'nothing can be undone while a review waits');
    assert.ok(!now.body.includes(review.id) && !now.body.includes('navy'), 'nothing about the change leaks to the app page');
    assert.ok(!now.body.includes(env.root));
    assert.equal(now.headers['cache-control'], 'no-store');

    // read-only, and not on the console origin
    assert.equal((await request(`${env.base}/_evolv/api/review-pending`, { method: 'POST', headers: { ...JSON_HEADERS, Origin: env.base }, body: '{}' })).status, 404);
    assert.equal((await request(`${env.base}/_evolv/api/review-pending`, { headers: { Origin: 'http://evil.example' } })).status, 403, 'a foreign Origin is refused');

    await call(env, 'POST', '/review/reject');
    await waitFor(async () => (await pending(env)).pending === false, { what: 'the flag to clear' });
  } finally {
    await env.close();
  }
});

test('while a review waits, a fresh page load carries the tag and the pending flag is true; accepting clears it', async () => {
  const env = await startEnv({ script: NAVY(), review: true });
  try {
    await submitAndWait(env);
    const home = await request(`${env.base}/`);
    assert.equal(count(home.body, REVIEW_TAG), 1);
    assert.equal((await pending(env)).pending, true);
    assert.equal((await call(env, 'POST', '/review/accept')).status, 200);
    assert.equal((await pending(env)).pending, false);
    const after = await request(`${env.base}/`);
    assert.equal(count(after.body, REVIEW_TAG), 1, 'the tag stays on the new version of the page too');
  } finally {
    await env.close();
  }
});

test('the app cannot use the loader route table to do anything else: the route list on the app origin is closed', async () => {
  const env = await startEnv({ review: true });
  try {
    for (const p of ['/_evolv/api/review', '/_evolv/api/review/accept', '/_evolv/api/review/reject', '/_evolv/api/review-pending/x', '/_evolv/api/status', '/_evolv/api/versions', '/_evolv/review-frame.html', '/_evolv/review-frame.js']) {
      for (const m of ['GET', 'POST']) {
        const r = await request(`${env.base}${p}`, { method: m, headers: { ...env.auth, ...(m === 'POST' ? { ...JSON_HEADERS, Origin: env.base } : {}) }, ...(m === 'POST' ? { body: '{}' } : {}) });
        assert.equal(r.status, 404, `${m} ${p}`);
      }
    }
  } finally {
    await env.close();
  }
});

// ---------- the review page: who may frame it ----------
test('only the review page may be framed, and only by the app origin; everything else keeps DENY', async () => {
  const env = await startEnv({ review: true });
  try {
    const page = await request(`${env.cbase}/review-frame.html`);
    assert.equal(page.status, 200);
    assert.match(page.headers['content-type'], /text\/html/);
    const csp = page.headers['content-security-policy'];
    assert.match(csp, /default-src 'self'/);
    assert.match(csp, /base-uri 'none'/);
    assert.match(csp, /form-action 'none'/);
    const ancestors = /frame-ancestors ([^;]+)/.exec(csp);
    assert.deepEqual(ancestors[1].trim().split(/\s+/).sort(), [`http://127.0.0.1:${env.port}`, `http://localhost:${env.port}`].sort());
    const frameSrc = /frame-src ([^;]+)/.exec(csp);
    assert.deepEqual(frameSrc[1].trim().split(/\s+/).sort(), [`http://127.0.0.1:${env.port}`, `http://127.0.0.1:${env.previewPort}`].sort());
    assert.ok(!/\*/.test(csp), 'no wildcard');
    assert.ok(!/unsafe-inline|unsafe-eval/.test(csp));
    assert.equal(page.headers['x-frame-options'], undefined, 'X-Frame-Options would block the app origin from framing it');
    assert.equal(page.headers['x-content-type-options'], 'nosniff');
    assert.equal(page.headers['cache-control'], 'no-store');
    assert.ok(!page.body.includes(env.sup.consoleKey), 'the page holds no secret');

    for (const f of ['/', '/console.js', '/console.css', '/review-frame.js', '/review-frame.css', '/undo-frame.js', '/undo-frame.css']) {
      const r = await request(`${env.cbase}${f}`);
      assert.equal(r.status, 200, f);
      assert.match(r.headers['content-security-policy'], /frame-ancestors 'none'/, `${f} must not be framable`);
      assert.equal(r.headers['x-frame-options'], 'DENY', f);
      assert.ok(!r.body.includes(env.sup.consoleKey));
    }
    const api = await call(env, 'GET', '/status');
    assert.match(api.headers['content-security-policy'], /frame-ancestors 'none'/);
    assert.equal(api.headers['x-frame-options'], 'DENY');
  } finally {
    await env.close();
  }
});

test('the review page and its files are only served for the exact names, and only by GET and HEAD', async () => {
  const env = await startEnv({ review: true });
  try {
    for (const p of ['/review-frame.html', '/review-frame.js', '/review-frame.css']) {
      assert.equal((await request(`${env.cbase}${p}`, { method: 'HEAD' })).status, 200, p);
      assert.equal((await request(`${env.cbase}${p}`, { method: 'POST', headers: { ...JSON_HEADERS, Origin: env.cbase }, body: '{}' })).status, 404, `POST ${p}`);
    }
    for (const p of ['/review-frame', '/review-frame.html/', '/REVIEW-FRAME.HTML', '/review-frame.html%00', '/..%2Freview-frame.html', '/review-frame.js.map', '/review-frame.htm']) {
      assert.ok([400, 404].includes((await request(`${env.cbase}${p}`)).status), p);
    }
    const appHost = await request(`${env.cbase}/review-frame.html`, { headers: { Host: 'evil.example' } });
    assert.equal(appHost.status, 403, 'the Host check still applies');
  } finally {
    await env.close();
  }
});

// ---------- review mode off: the loader and the undo bar stay, the review parts go ----------
test('with review mode off the loader and undo bar still work, but the review page and the preview framing do not exist', async () => {
  const env = await startEnv({ review: false });
  try {
    assert.equal(count((await request(`${env.base}/`)).body, REVIEW_TAG), 1, 'the loader is still injected (it also shows the undo bar)');
    assert.equal((await request(`${env.base}/_evolv/review.js`)).status, 200);
    assert.deepEqual(json(await request(`${env.base}/_evolv/api/review-pending`)), { pending: false, undoable: false, redoable: false });
    assert.equal((await request(`${env.cbase}/review-frame.html`)).status, 404, 'no review page');
    assert.equal((await request(`${env.cbase}/review-frame.js`)).status, 404);
    assert.equal((await request(`${env.cbase}/undo-frame.html`)).status, 200, 'the undo bar page is served');
    const page = await request(`${env.cbase}/`);
    assert.ok(!/frame-src/.test(page.headers['content-security-policy']), 'the console page frames nothing');
    assert.match(page.headers['content-security-policy'], /frame-ancestors 'none'/);
  } finally {
    await env.close();
  }
});
