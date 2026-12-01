// Undo and redo from the app page, end to end (MVP PRD section 19): a real supervisor, real sandboxed app,
// fake AI. The flags the loader polls must match History, and the bar page may be framed by the app origin only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startEnv, changeScript } from '../../test-fixtures/helpers/env.js';
import { request, waitFor, ROOT } from '../../test-fixtures/helpers/helpers.js';

const NAVY_CSS = fs.readFileSync(path.join(ROOT, 'seed', 'public', 'style.css'), 'utf8').replace('#6366f1', '#000080');
const NAVY = () => changeScript({ 'public/style.css': NAVY_CSS }, 'Made the page navy.');
const JSON_HEADERS = { 'Content-Type': 'application/json' };
const json = (r) => JSON.parse(r.body);
const flags = (env) => request(`${env.base}/_evolv/api/review-pending`).then(json);
const call = (env, method, p, { origin = env.cbase } = {}) =>
  request(`${env.cbase}/api${p}`, { method, headers: { ...env.auth, ...(method === 'GET' ? {} : { ...JSON_HEADERS, Origin: origin }) }, ...(method === 'GET' ? {} : { body: '{}' }) });
const flagsEventually = (env, want, what) => waitFor(async () => { const f = await flags(env); return JSON.stringify(f) === JSON.stringify(want) ? f : null; }, { timeout: 8000, what });

test('the flags follow History: nothing to undo at first, undo after a change, redo after an undo', async () => {
  const env = await startEnv({ script: NAVY(), review: false });
  try {
    assert.deepEqual(await flags(env), { pending: false, undoable: false, redoable: false }, 'version 1 has nothing to undo');
    assert.equal((await env.runChange('Make it navy')).last.type, 'done');
    await flagsEventually(env, { pending: false, undoable: true, redoable: false }, 'undoable after a change');

    assert.equal((await call(env, 'POST', '/versions/undo')).status, 200);
    await flagsEventually(env, { pending: false, undoable: false, redoable: true }, 'redoable after an undo (back at version 1)');

    assert.equal((await call(env, 'POST', '/versions/redo')).status, 200);
    await flagsEventually(env, { pending: false, undoable: true, redoable: false }, 'undoable again after a redo');
  } finally {
    await env.close();
  }
});

test('the flags are exactly three booleans, and leak nothing about the change or the history', async () => {
  const env = await startEnv({ script: NAVY(), review: false });
  try {
    await env.runChange('Make it navy');
    await flagsEventually(env, { pending: false, undoable: true, redoable: false }, 'flags');
    const res = await request(`${env.base}/_evolv/api/review-pending`);
    const body = json(res);
    assert.deepEqual(Object.keys(body).sort(), ['pending', 'redoable', 'undoable']);
    assert.ok(Object.values(body).every((v) => typeof v === 'boolean'));
    assert.ok(!res.body.includes('navy') && !res.body.includes(env.root));
    assert.equal(res.headers['cache-control'], 'no-store');
  } finally {
    await env.close();
  }
});

test('while a change is running or waiting for review, nothing can be undone, so the bar is hidden', async () => {
  const env = await startEnv({ script: NAVY(), review: true });
  try {
    // first make a version to undo, through a review
    const sub = await env.submit('Make it navy');
    assert.equal(sub.status, 202);
    await waitFor(async () => json(await call(env, 'GET', '/review')).review, { timeout: 30000, what: 'review' });
    assert.deepEqual(await flags(env), { pending: true, undoable: false, redoable: false }, 'a review is open');
    assert.equal((await call(env, 'POST', '/review/accept')).status, 200);
    await flagsEventually(env, { pending: false, undoable: true, redoable: false }, 'undoable after the accepted change');

    // a change that is running hides the bar again
    env.fake.setScript(() => ({ ...NAVY()[0], delayMs: 1500 }));
    const second = await env.submit('Another one');
    assert.equal(second.status, 202);
    await waitFor(async () => (await env.status()).change, { what: 'the change to be running' });
    assert.deepEqual(await flags(env), { pending: false, undoable: false, redoable: false }, 'a running change hides the bar');
    const cancel = await request(`${env.cbase}/api/changes/${json(second).id}/cancel`, { method: 'POST', headers: { ...env.auth, ...JSON_HEADERS, Origin: env.cbase }, body: '{}' });
    assert.equal(cancel.status, 200);
    await waitFor(async () => (await env.status()).change === null, { what: 'the change to stop' });
    await flagsEventually(env, { pending: false, undoable: true, redoable: false }, 'the bar returns');
  } finally {
    await env.close();
  }
});

test('a real undo through the console route, as the bar sends it, puts the old version live', async () => {
  const env = await startEnv({ script: NAVY(), review: false });
  try {
    const seedCss = (await request(`${env.base}/style.css`)).body;
    await env.runChange('Make it navy');
    assert.match((await request(`${env.base}/style.css`)).body, /#000080/);
    const res = await call(env, 'POST', '/versions/undo');
    assert.equal(res.status, 200, res.body);
    assert.equal((await request(`${env.base}/style.css`)).body, seedCss);
    assert.match(json(res).version.summary, /undid version 2/i);
  } finally {
    await env.close();
  }
});

// ---------- the bar page: who may frame it ----------
test('the bar page may be framed by the app origin only, frames nothing itself, and is served whatever review mode says', async () => {
  for (const review of [true, false]) {
    const env = await startEnv({ review });
    try {
      const page = await request(`${env.cbase}/undo-frame.html`);
      assert.equal(page.status, 200, `review ${review}`);
      assert.match(page.headers['content-type'], /text\/html/);
      const csp = page.headers['content-security-policy'];
      assert.match(csp, /default-src 'self'/);
      assert.match(csp, /base-uri 'none'/);
      assert.match(csp, /form-action 'none'/);
      assert.ok(!/frame-src/.test(csp), 'it frames nothing');
      assert.ok(!/\*|unsafe-inline|unsafe-eval/.test(csp));
      const ancestors = /frame-ancestors ([^;]+)/.exec(csp);
      assert.deepEqual(ancestors[1].trim().split(/\s+/).sort(), [`http://127.0.0.1:${env.port}`, `http://localhost:${env.port}`].sort());
      assert.equal(page.headers['x-frame-options'], undefined);
      assert.equal(page.headers['x-content-type-options'], 'nosniff');
      assert.ok(!page.body.includes(env.sup.consoleKey), 'no secret in the page');

      for (const f of ['/undo-frame.js', '/undo-frame.css']) {
        const r = await request(`${env.cbase}${f}`);
        assert.equal(r.status, 200, f);
        assert.match(r.headers['content-security-policy'], /frame-ancestors 'none'/, `${f} must not be framable`);
        assert.equal(r.headers['x-frame-options'], 'DENY', f);
        assert.ok(!r.body.includes(env.sup.consoleKey));
      }
    } finally {
      await env.close();
    }
  }
});

test('the bar page and its files are only served for the exact names, by GET and HEAD, and the Host check applies', async () => {
  const env = await startEnv({ review: false });
  try {
    for (const p of ['/undo-frame.html', '/undo-frame.js', '/undo-frame.css']) {
      assert.equal((await request(`${env.cbase}${p}`, { method: 'HEAD' })).status, 200, p);
      assert.equal((await request(`${env.cbase}${p}`, { method: 'POST', headers: { ...JSON_HEADERS, Origin: env.cbase }, body: '{}' })).status, 404, `POST ${p}`);
    }
    for (const p of ['/undo-frame', '/undo-frame.html/', '/UNDO-FRAME.HTML', '/undo-frame.js.map', '/undo-frame.htm', '/..%2Fundo-frame.html']) {
      assert.ok([400, 404].includes((await request(`${env.cbase}${p}`)).status), p);
    }
    assert.equal((await request(`${env.cbase}/undo-frame.html`, { headers: { Host: 'evil.example' } })).status, 403);
  } finally {
    await env.close();
  }
});

// ---------- the app page still cannot undo anything itself ----------
test('SEC-12: undo and redo still do not exist on the app origin, with or without the token', async () => {
  const env = await startEnv({ script: NAVY(), review: false });
  try {
    await env.runChange('Make it navy');
    const before = (await env.versions()).length;
    for (const p of ['/_evolv/api/versions/undo', '/_evolv/api/versions/redo', '/_evolv/api/versions', '/_evolv/api/versions/1/restore', '/_evolv/undo-frame.html', '/_evolv/undo-frame.js']) {
      for (const headers of [{}, env.auth]) {
        const r = await request(`${env.base}${p}`, { method: 'POST', headers: { ...headers, ...JSON_HEADERS, Origin: env.base }, body: '{}' });
        assert.ok([403, 404].includes(r.status), `POST ${p} answered ${r.status}`);
        const g = await request(`${env.base}${p}`, { headers });
        assert.ok([403, 404].includes(g.status), `GET ${p} answered ${g.status}`);
      }
    }
    assert.equal((await env.versions()).length, before, 'nothing ran');
  } finally {
    await env.close();
  }
});
