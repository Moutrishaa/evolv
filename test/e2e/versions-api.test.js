// B4 end to end: a real supervisor, real sandboxed app, real verifier, fake AI. History, diff, undo,
// redo and restore are served on the console origin only, with the token and Origin (SEC-9, SEC-12).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startEnv, changeScript, AI_KEY } from '../../test-fixtures/helpers/env.js';
import { request, waitFor, gitOut, ROOT } from '../../test-fixtures/helpers/helpers.js';
import { reply, toolUse } from '../../test-fixtures/fakes/fake-provider.js';

const NAVY_CSS = fs.readFileSync(path.join(ROOT, 'seed', 'public', 'style.css'), 'utf8').replace('#6366f1', '#000080');
const JSON_HEADERS = { 'Content-Type': 'application/json' };

/** A console-origin call, signed in, with the console Origin on writes. */
const call = (env, method, p, { headers = {}, origin = env.cbase } = {}) =>
  request(`${env.cbase}/api${p}`, { method, headers: { ...env.auth, ...(method === 'GET' ? {} : { ...JSON_HEADERS, Origin: origin }), ...headers }, ...(method === 'GET' ? {} : { body: '{}' }) });
const json = (r) => JSON.parse(r.body);
const liveCss = (env) => request(`${env.base}/style.css`).then((r) => r.body);

test('History lists versions newest first with what can be undone or redone', async () => {
  const env = await startEnv({ script: changeScript({ 'public/style.css': NAVY_CSS }, 'Made the page navy.') });
  try {
    let h = json(await call(env, 'GET', '/versions'));
    assert.equal(h.current, 1);
    assert.equal(h.undoable, null, 'nothing to undo on the first version');
    assert.equal(h.redoable, null);
    assert.equal((await env.runChange('Make it navy')).last.type, 'done');
    h = json(await call(env, 'GET', '/versions'));
    assert.equal(h.current, 2);
    assert.deepEqual(h.versions.map((v) => v.id), [2, 1]);
    assert.equal(h.versions[0].summary, 'Made the page navy.');
    assert.equal(h.versions[0].request, 'Make it navy');
    assert.ok(h.versions[0].tokens > 0);
    assert.equal(h.undoable, 2, 'undo would remove version 2');
    assert.ok(h.versions.every((v) => v.hash === undefined), 'git hashes are not exposed');
    assert.ok(!r_text(h).includes(env.root) && !r_text(h).includes(AI_KEY));
  } finally {
    await env.close();
  }
});
const r_text = (o) => JSON.stringify(o);

test('ACCEPTANCE 5: undo puts the previous look back, as a new version, over HTTP', async () => {
  const env = await startEnv({ script: changeScript({ 'public/style.css': NAVY_CSS }, 'Made the page navy.') });
  try {
    const seedCss = await liveCss(env);
    await env.runChange('Make it navy');
    assert.match(await liveCss(env), /#000080/);

    const res = await call(env, 'POST', '/versions/undo');
    assert.equal(res.status, 200, res.body);
    const { version } = json(res);
    assert.equal(version.id, 3);
    assert.equal(version.kind, 'undo');
    assert.match(version.summary, /undid version 2/i);

    assert.equal(await liveCss(env), seedCss, 'the live app looks like it did before the change');
    const st = await env.status();
    assert.equal(st.version.current, 3);
    assert.equal(st.change, null, 'a version operation is not shown as a cancellable change');
    assert.deepEqual((await env.versions()).map((v) => v.id), [3, 2, 1]);
    assert.deepEqual(env.workspaces(), [], 'the verification copy was discarded');
    assert.equal((await gitOut(env.appDir, ['status', '--porcelain'])).trim(), '');
    assert.ok(!res.body.includes(env.root));
  } finally {
    await env.close();
  }
});

test('redo brings the change back, undo again removes it, and a refused redo says why', async () => {
  const env = await startEnv({ script: changeScript({ 'public/style.css': NAVY_CSS }, 'Made the page navy.') });
  try {
    await env.runChange('Make it navy');
    const none = await call(env, 'POST', '/versions/redo');
    assert.equal(none.status, 409);
    assert.equal(json(none).error.code, 'no_redo');

    await call(env, 'POST', '/versions/undo');
    const h = json(await call(env, 'GET', '/versions'));
    assert.equal(h.redoable, 2, 'redo would bring version 2 back');
    const redo = await call(env, 'POST', '/versions/redo');
    assert.equal(redo.status, 200, redo.body);
    assert.equal(json(redo).version.id, 4);
    assert.match(await liveCss(env), /#000080/);

    assert.equal((await call(env, 'POST', '/versions/undo')).status, 200);
    assert.doesNotMatch(await liveCss(env), /#000080/);
    const again = await call(env, 'POST', '/versions/undo');
    assert.equal(again.status, 409);
    assert.equal(json(again).error.code, 'no_undo');
    assert.equal((await env.status()).version.current, 5);
  } finally {
    await env.close();
  }
});

test('restore goes back to any earlier version; restoring the current one is refused', async () => {
  const env = await startEnv({ script: changeScript({ 'public/style.css': NAVY_CSS }, 'Made the page navy.') });
  try {
    await env.runChange('Make it navy');
    const refused = await call(env, 'POST', '/versions/2/restore');
    assert.equal(refused.status, 409);
    assert.equal(json(refused).error.code, 'already_current');
    const res = await call(env, 'POST', '/versions/1/restore');
    assert.equal(res.status, 200, res.body);
    assert.equal(json(res).version.kind, 'restore');
    assert.doesNotMatch(await liveCss(env), /#000080/);
    assert.equal((await call(env, 'POST', '/versions/99/restore')).status, 404);
    assert.equal((await call(env, 'POST', '/versions/abc/restore')).status, 404);
  } finally {
    await env.close();
  }
});

test('diff shows the change, as plain text', async () => {
  const env = await startEnv({ script: changeScript({ 'public/style.css': NAVY_CSS }, 'Made the page navy.') });
  try {
    await env.runChange('Make it navy');
    const d = json(await call(env, 'GET', '/versions/2/diff'));
    assert.equal(d.id, 2);
    assert.match(d.diff, /\+.*#000080/);
    assert.deepEqual(d.files, [{ path: 'public/style.css', status: 'modified' }]);
    assert.equal(d.truncated, false);
    assert.equal((await call(env, 'GET', '/versions/9/diff')).status, 404);
    assert.ok(!d.diff.includes(env.root));
  } finally {
    await env.close();
  }
});

test('an undo whose result does not pass verification is refused and the live app keeps running untouched', async () => {
  // v2 = a normal change. Then v3 breaks the recovery link in a way verification catches on the NEXT apply:
  // restoring to a version without the recovery link must be refused by the checks.
  const NO_LINK = '<!doctype html><h1>No way back</h1>';
  const env = await startEnv({ script: changeScript({ 'public/index.html': NO_LINK }, 'Simplified.'), prepare: null });
  try {
    // Force a version with no recovery link into History directly (as if it had gone live before the check existed).
    await gitOut(env.appDir, ['config', 'user.name', 'Evolv']);
    fs.writeFileSync(path.join(env.appDir, 'public', 'index.html'), NO_LINK);
    await gitOut(env.appDir, ['add', '-A']);
    await gitOut(env.appDir, ['commit', '-q', '-m', 'Hand-made version without the link']);
    fs.writeFileSync(path.join(env.appDir, 'public', 'index.html'), fs.readFileSync(path.join(ROOT, 'seed', 'public', 'index.html'), 'utf8'));
    await gitOut(env.appDir, ['add', '-A']);
    await gitOut(env.appDir, ['commit', '-q', '-m', 'Hand-made version with the link']);
    const pid = env.sup.app.status().pid;
    const spawns = env.sup.app.status().spawns;

    const res = await call(env, 'POST', '/versions/2/restore'); // version 2 has no recovery link
    assert.equal(res.status, 422, res.body);
    const body = json(res);
    assert.equal(body.error.code, 'verify_failed');
    assert.match(body.error.message, /did not pass the automatic checks/i);
    assert.match(body.error.message, /your app was not changed/i);
    assert.equal(env.sup.app.status().pid, pid, 'the live app was not restarted');
    assert.equal(env.sup.app.status().spawns, spawns);
    assert.equal((await env.versions()).length, 3);
    assert.deepEqual(env.workspaces(), []);
  } finally {
    await env.close();
  }
});

test('undo is busy while a change is running (409), and the change is not disturbed', async () => {
  const env = await startEnv({
    script: [reply([toolUse('write_file', { path: 'public/style.css', content: NAVY_CSS }), toolUse('finish', { summary: 'Slow change.' })], { delayMs: 1500 })],
  });
  try {
    const sub = await env.submit('A slow one');
    assert.equal(sub.status, 202);
    const { id } = json(sub);
    await waitFor(async () => (await env.status()).change, { what: 'the change to be running' });
    const res = await call(env, 'POST', '/versions/undo');
    assert.equal(res.status, 409);
    assert.equal(json(res).error.code, 'busy');
    const cancel = await request(`${env.cbase}/api/changes/${id}/cancel`, { method: 'POST', headers: { ...env.auth, ...JSON_HEADERS, Origin: env.cbase }, body: '{}' });
    assert.equal(cancel.status, 200);
    await waitFor(async () => (await env.status()).change === null, { what: 'the change to stop' });
  } finally {
    await env.close();
  }
});

// ---------- security: SEC-9 token and Origin, SEC-12 origin separation ----------
const WRITES = [['POST', '/versions/undo'], ['POST', '/versions/redo'], ['POST', '/versions/1/restore']];
const READS = [['GET', '/versions'], ['GET', '/versions/1/diff']];

test('SEC-9: every history route needs the bearer token, and writes need the console Origin', async () => {
  const env = await startEnv();
  try {
    for (const [m, p] of [...READS, ...WRITES]) {
      const noToken = await request(`${env.cbase}/api${p}`, { method: m, headers: m === 'GET' ? {} : { ...JSON_HEADERS, Origin: env.cbase }, ...(m === 'GET' ? {} : { body: '{}' }) });
      assert.equal(noToken.status, 401, `${m} ${p} without a token`);
      const wrongToken = await request(`${env.cbase}/api${p}`, { method: m, headers: { Authorization: `Bearer ${'0'.repeat(64)}`, ...(m === 'GET' ? {} : { ...JSON_HEADERS, Origin: env.cbase }) }, ...(m === 'GET' ? {} : { body: '{}' }) });
      assert.equal(wrongToken.status, 401, `${m} ${p} with a wrong token`);
    }
    for (const [m, p] of WRITES) {
      const noOrigin = await request(`${env.cbase}/api${p}`, { method: m, headers: { ...env.auth, ...JSON_HEADERS }, body: '{}' });
      assert.equal(noOrigin.status, 403, `${m} ${p} without an Origin`);
      const appOrigin = await call(env, m, p, { origin: env.base });
      assert.equal(appOrigin.status, 403, `${m} ${p} from the app origin`);
      const evil = await call(env, m, p, { origin: 'http://evil.example' });
      assert.equal(evil.status, 403, `${m} ${p} from another site`);
    }
    assert.equal((await env.versions()).length, 1, 'nothing ran');
  } finally {
    await env.close();
  }
});

test('SEC-12: history, diff, undo, redo and restore do not exist on the app origin, even with the real token', async () => {
  const env = await startEnv({ script: changeScript({ 'public/style.css': NAVY_CSS }) });
  try {
    await env.runChange('Make it navy');
    const before = (await env.versions()).length;
    for (const [m, p] of [...READS, ...WRITES]) {
      for (const origin of [env.base, env.cbase]) {
        const res = await request(`${env.base}/_evolv/api${p}`, { method: m, headers: { ...env.auth, ...JSON_HEADERS, Origin: origin }, ...(m === 'GET' ? {} : { body: '{}' }) });
        assert.ok([403, 404].includes(res.status), `${m} /_evolv/api${p} on the app port answered ${res.status}`);
        assert.notEqual(res.status, 200);
      }
      const bare = await request(`${env.base}/_evolv/api${p}`, { method: m, headers: m === 'GET' ? {} : { ...JSON_HEADERS, Origin: env.base }, ...(m === 'GET' ? {} : { body: '{}' }) });
      assert.equal(bare.status, 404, `${m} ${p} from an app page`);
    }
    assert.equal((await env.versions()).length, before, 'the handlers never ran');
  } finally {
    await env.close();
  }
});
