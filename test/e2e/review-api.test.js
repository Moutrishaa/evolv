// Review mode end to end: a real supervisor, real sandboxed live app AND preview, real verifier, fake AI.
// Accept and Reject exist only on the console origin (SEC-14); the console page alone may frame the
// live app and the preview, on exactly two ports (SEC-15).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { startEnv, changeScript, AI_KEY } from '../../test-fixtures/helpers/env.js';
import { readSse } from '../../test-fixtures/helpers/net.js';
import { request, waitFor, ROOT } from '../../test-fixtures/helpers/helpers.js';

const NAVY_CSS = fs.readFileSync(path.join(ROOT, 'seed', 'public', 'style.css'), 'utf8').replace('#6366f1', '#000080');
const NAVY = () => changeScript({ 'public/style.css': NAVY_CSS }, 'Made the page navy.');
const JSON_HEADERS = { 'Content-Type': 'application/json' };

const call = (env, method, p, { headers = {}, origin = env.cbase } = {}) =>
  request(`${env.cbase}/api${p}`, { method, headers: { ...env.auth, ...(method === 'GET' ? {} : { ...JSON_HEADERS, Origin: origin }), ...headers }, ...(method === 'GET' ? {} : { body: '{}' }) });
const json = (r) => JSON.parse(r.body);
const liveCss = (env) => request(`${env.base}/style.css`).then((r) => r.body);
const previewCss = (env) => request(`http://127.0.0.1:${env.previewPort}/style.css`).then((r) => r.body);
const portOpen = (p) => new Promise((resolve) => { const s = net.connect({ host: '127.0.0.1', port: p }); s.once('connect', () => (s.destroy(), resolve(true))); s.once('error', () => resolve(false)); });

/** Submits from an "app page" and waits until the change is in review. Returns { id, review }. */
async function submitAndWait(env, text = 'Make it navy') {
  const res = await env.submit(text);
  assert.equal(res.status, 202, res.body);
  const { id } = json(res);
  const review = await waitFor(async () => json(await call(env, 'GET', '/review')).review, { timeout: 30000, what: 'the change to reach review' });
  return { id, review };
}
const events = (env, id, until) => readSse(`${env.base}/_evolv/api/changes/${id}/events`, { until, timeout: 20000 }).then((r) => r.events);

test('a change waits for review: the live app is untouched, and the preview shows the new look beside it', async () => {
  const env = await startEnv({ script: NAVY(), review: true });
  try {
    const seedCss = await liveCss(env);
    const { id, review } = await submitAndWait(env);

    assert.equal(review.id, id);
    assert.equal(review.request, 'Make it navy');
    assert.equal(review.summary, 'Made the page navy.');
    assert.deepEqual(review.files, [{ path: 'public/style.css', status: 'modified' }]);
    assert.match(review.diff, /\+.*#000080/);
    assert.equal(review.truncated, false);
    assert.equal(review.previewUrl, `http://127.0.0.1:${env.previewPort}/`);
    assert.equal(review.liveUrl, `${env.base}/`);
    assert.ok(Date.parse(review.expiresAt) > Date.now());

    // The slider's two sides: the live app still looks the old way, the preview looks the new way.
    assert.equal(await liveCss(env), seedCss, 'live is unchanged');
    assert.match(await previewCss(env), /#000080/, 'the preview shows the change');
    assert.equal((await env.versions()).length, 1, 'no new version yet');

    const st = await env.status();
    assert.deepEqual(st.change, { id, phase: 'review' });
    assert.equal(st.version.current, 1);

    const body = JSON.stringify(review) + JSON.stringify(st);
    assert.ok(!body.includes(env.root) && !body.includes(AI_KEY), 'no real paths and no key');

    const evs = await events(env, id, (e) => e.type === 'review');
    const ev = evs.find((e) => e.type === 'review');
    assert.equal(ev.data.summary, 'Made the page navy.');
    assert.deepEqual(ev.data.files, ['public/style.css']);
    assert.ok(!('diff' in ev.data), 'the event stream carries no file contents');
    assert.ok(!JSON.stringify(evs).includes(env.root));

    await call(env, 'POST', '/review/reject');
  } finally {
    await env.close();
  }
});

test('Accept puts the change live, stops the preview, and the widget stream ends with done', async () => {
  const env = await startEnv({ script: NAVY(), review: true });
  try {
    const { id } = await submitAndWait(env);
    const res = await call(env, 'POST', '/review/accept');
    assert.equal(res.status, 200, res.body);
    assert.equal(json(res).version.id, 2);
    assert.equal(json(res).version.summary, 'Made the page navy.');

    assert.match(await liveCss(env), /#000080/, 'live now looks new');
    assert.equal(await portOpen(env.previewPort), false, 'the preview is gone');
    assert.deepEqual(env.workspaces(), []);
    assert.equal(json(await call(env, 'GET', '/review')).review, null);
    assert.equal((await env.status()).change, null);
    assert.equal((await env.status()).version.current, 2);

    const evs = await events(env, id, (e) => e.type === 'done');
    const types = evs.map((e) => e.type);
    for (const t of ['accepted', 'staged', 'verify', 'review', 'promoting', 'done']) assert.ok(types.includes(t), `missing ${t}: ${types}`);
    assert.ok(types.indexOf('review') < types.indexOf('promoting'));
    assert.equal(evs.at(-1).data.version, 2);
  } finally {
    await env.close();
  }
});

test('Reject discards the change: live unchanged, preview gone, and the widget stream says so', async () => {
  const env = await startEnv({ script: NAVY(), review: true });
  try {
    const seedCss = await liveCss(env);
    const { id } = await submitAndWait(env);
    const res = await call(env, 'POST', '/review/reject');
    assert.equal(res.status, 200, res.body);
    assert.deepEqual(json(res), { rejected: true });

    assert.equal(await liveCss(env), seedCss);
    assert.equal(await portOpen(env.previewPort), false);
    assert.deepEqual(env.workspaces(), []);
    assert.equal((await env.versions()).length, 1);
    assert.equal((await env.status()).change, null);

    const evs = await events(env, id, (e) => e.type === 'failed');
    const failed = evs.at(-1);
    assert.equal(failed.data.code, 'rejected');
    assert.match(failed.data.message, /rejected/i);
    assert.match(failed.data.message, /not changed/i);

    // and the system is immediately usable again
    env.fake.setScript(() => NAVY()[0]);
    const again = await submitAndWait(env, 'Try again');
    assert.ok(again.id !== id);
    await call(env, 'POST', '/review/accept');
    assert.equal((await env.status()).version.current, 2);
  } finally {
    await env.close();
  }
});

test('Cancel (from the widget or the console) during review discards it', async () => {
  const env = await startEnv({ script: NAVY(), review: true });
  try {
    const { id } = await submitAndWait(env);
    const cancel = await request(`${env.cbase}/api/changes/${id}/cancel`, { method: 'POST', headers: { ...env.auth, ...JSON_HEADERS, Origin: env.cbase }, body: '{}' });
    assert.equal(cancel.status, 200, cancel.body);
    await waitFor(async () => (await env.status()).change === null, { what: 'the change to finish and clean up' });
    assert.equal(json(await call(env, 'GET', '/review')).review, null);
    assert.equal(await portOpen(env.previewPort), false);
    assert.deepEqual(env.workspaces(), []);
    assert.equal((await env.versions()).length, 1);
  } finally {
    await env.close();
  }
});

test('an unanswered review expires and is discarded', async () => {
  const env = await startEnv({ script: NAVY(), review: true, reviewTimeoutMs: 700 });
  try {
    const { id } = await submitAndWait(env);
    const evs = await events(env, id, (e) => e.type === 'failed');
    assert.equal(evs.at(-1).data.code, 'review_expired');
    assert.match(evs.at(-1).data.message, /not changed/i);
    assert.equal(await portOpen(env.previewPort), false);
    assert.equal((await env.versions()).length, 1);
  } finally {
    await env.close();
  }
});

test('while a change waits, another change, undo and restore are busy; and nothing is waiting when idle', async () => {
  const env = await startEnv({ script: NAVY(), review: true });
  try {
    assert.equal(json(await call(env, 'GET', '/review')).review, null);
    for (const p of ['/review/accept', '/review/reject']) {
      const r = await call(env, 'POST', p);
      assert.equal(r.status, 404, p);
      assert.equal(json(r).error.code, 'not_found');
    }
    await submitAndWait(env);
    assert.equal((await env.submit('another')).status, 409);
    assert.equal(json(await call(env, 'POST', '/versions/undo')).error.code, 'busy');
    assert.equal(json(await call(env, 'POST', '/versions/1/restore')).error.code, 'busy');
    await call(env, 'POST', '/review/reject');
  } finally {
    await env.close();
  }
});

test('Status says whether review mode is on', async () => {
  const on = await startEnv({ review: true });
  const off = await startEnv({ review: false });
  try {
    assert.equal((await on.status()).reviewMode, true);
    assert.equal((await off.status()).reviewMode, false);
  } finally {
    await on.close();
    await off.close();
  }
});

test('with review mode off, a change still goes straight live and no preview is ever used', async () => {
  const env = await startEnv({ script: NAVY(), review: false });
  try {
    const run = await env.runChange('Make it navy');
    assert.equal(run.last.type, 'done');
    assert.ok(!run.events.some((e) => e.type === 'review'));
    assert.equal(json(await call(env, 'GET', '/review')).review, null);
    assert.equal(await portOpen(env.previewPort), false);
  } finally {
    await env.close();
  }
});

test('shutting the supervisor down during a review stops the preview and cleans up', async () => {
  const env = await startEnv({ script: NAVY(), review: true });
  try {
    await submitAndWait(env);
    assert.equal(await portOpen(env.previewPort), true);
    await env.sup.close();
    assert.equal(await portOpen(env.previewPort), false, 'no orphaned preview process');
    assert.deepEqual(env.workspaces(), []);
  } finally {
    await env.close().catch(() => {});
  }
});

// ---------- security ----------
const REVIEW_ROUTES = [['GET', '/review'], ['POST', '/review/accept'], ['POST', '/review/reject']];

test('SEC-9: the review routes need the bearer token, and Accept and Reject need the console Origin', async () => {
  const env = await startEnv({ script: NAVY(), review: true });
  try {
    await submitAndWait(env);
    for (const [m, p] of REVIEW_ROUTES) {
      const body = m === 'GET' ? {} : { body: '{}' };
      const noToken = await request(`${env.cbase}/api${p}`, { method: m, headers: m === 'GET' ? {} : { ...JSON_HEADERS, Origin: env.cbase }, ...body });
      assert.equal(noToken.status, 401, `${m} ${p} without a token`);
      const wrong = await request(`${env.cbase}/api${p}`, { method: m, headers: { Authorization: `Bearer ${'0'.repeat(64)}`, ...(m === 'GET' ? {} : { ...JSON_HEADERS, Origin: env.cbase }) }, ...body });
      assert.equal(wrong.status, 401, `${m} ${p} with a wrong token`);
    }
    for (const p of ['/review/accept', '/review/reject']) {
      assert.equal((await request(`${env.cbase}/api${p}`, { method: 'POST', headers: { ...env.auth, ...JSON_HEADERS }, body: '{}' })).status, 403, `${p} without an Origin`);
      assert.equal((await call(env, 'POST', p, { origin: env.base })).status, 403, `${p} from the app origin`);
      assert.equal((await call(env, 'POST', p, { origin: 'http://evil.example' })).status, 403, `${p} from another site`);
      assert.equal((await call(env, 'POST', p, { origin: `http://127.0.0.1:${env.previewPort}` })).status, 403, `${p} from the PREVIEW page itself`);
    }
    assert.notEqual(json(await call(env, 'GET', '/review')).review, null, 'the change is still waiting: nothing got through');
    await call(env, 'POST', '/review/reject');
  } finally {
    await env.close();
  }
});

test('SEC-14: an app page cannot approve its own change: review routes do not exist on the app origin', async () => {
  const env = await startEnv({ script: NAVY(), review: true });
  try {
    await submitAndWait(env);
    for (const [m, p] of REVIEW_ROUTES) {
      for (const origin of [env.base, env.cbase, `http://127.0.0.1:${env.previewPort}`]) {
        for (const headers of [{}, env.auth]) {
          const res = await request(`${env.base}/_evolv/api${p}`, { method: m, headers: { ...headers, ...JSON_HEADERS, Origin: origin }, ...(m === 'GET' ? {} : { body: '{}' }) });
          assert.ok([403, 404].includes(res.status), `${m} /_evolv/api${p} on the app port answered ${res.status}`);
        }
      }
      const plain = await request(`${env.base}/_evolv/api${p}`, { method: m, headers: m === 'GET' ? {} : { ...JSON_HEADERS, Origin: env.base }, ...(m === 'GET' ? {} : { body: '{}' }) });
      assert.equal(plain.status, 404, `${m} ${p} from an app page`);
    }
    // The preview server (AI-written code on another port) has no way to accept either.
    assert.equal((await request(`http://127.0.0.1:${env.previewPort}/_evolv/api/review/accept`, { method: 'POST', headers: JSON_HEADERS, body: '{}' })).status === 200, false);
    assert.notEqual(json(await call(env, 'GET', '/review')).review, null, 'still waiting');
    assert.equal((await env.versions()).length, 1);
    await call(env, 'POST', '/review/reject');
  } finally {
    await env.close();
  }
});

test('SEC-15: only the console page may frame anything, and only the live app and the preview, on exact ports', async () => {
  const env = await startEnv({ review: true });
  try {
    const page = await request(`${env.cbase}/`);
    const csp = page.headers['content-security-policy'];
    assert.match(csp, /default-src 'self'/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.match(csp, /base-uri 'none'/);
    assert.match(csp, /form-action 'none'/);
    const frame = /frame-src ([^;]+)/.exec(csp);
    assert.ok(frame, `no frame-src in: ${csp}`);
    assert.deepEqual(frame[1].trim().split(/\s+/).sort(), [`http://127.0.0.1:${env.port}`, `http://127.0.0.1:${env.previewPort}`].sort());
    assert.ok(!/\*/.test(csp), 'no wildcards anywhere');
    assert.equal(page.headers['x-frame-options'], 'DENY');
    assert.equal(page.headers['x-content-type-options'], 'nosniff');

    // Nothing else is relaxed: API answers, the console's other files, and the app origin keep the strict policy.
    const strict = (r, what) => {
      const c = r.headers['content-security-policy'];
      assert.ok(c, `${what} has a policy`);
      assert.ok(!/frame-src/.test(c), `${what} must not allow framing`);
      assert.match(c, /default-src 'self'/);
    };
    strict(await request(`${env.cbase}/console.js`), 'console.js');
    strict(await request(`${env.cbase}/console.css`), 'console.css');
    strict(await call(env, 'GET', '/status'), 'an API answer');
    strict(await request(`${env.cbase}/api/status`), 'an unauthenticated API answer');
    strict(await request(`${env.base}/_evolv`), 'the app-origin console redirect');
    strict(await request(`${env.base}/_evolv/api/nothing`), 'an app-origin API answer');
  } finally {
    await env.close();
  }
});
