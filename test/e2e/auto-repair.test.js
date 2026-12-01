// Automatic repair end to end (MVP PRD section 21): real supervisor, real sandboxed app, real verifier and promotion,
// a fake AI. A change that breaks start-up is repaired once, over HTTP and SSE, in both review modes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startEnv, AI_KEY } from '../../test-fixtures/helpers/env.js';
import { request, waitFor } from '../../test-fixtures/helpers/helpers.js';
import { reply, toolUse } from '../../test-fixtures/fakes/fake-provider.js';
import { CRASH_ON_START, SEED_SERVER } from '../../test-fixtures/apps/apps.js';

const BREAK = reply([toolUse('write_file', { path: 'public/note.txt', content: 'hello' }), toolUse('write_file', { path: 'server.js', content: CRASH_ON_START }), toolUse('finish', { summary: 'Added a note page.' })]);
const FIX = reply([toolUse('write_file', { path: 'server.js', content: `${SEED_SERVER}\n// repaired\n` }), toolUse('finish', { summary: 'Added a note page and fixed a start-up problem.' })]);
const JSON_HEADERS = { 'Content-Type': 'application/json' };

test('a change that cannot start is repaired and goes live as one version, and the stream tells the story', async () => {
  const env = await startEnv({ repair: true, script: [BREAK, FIX] });
  try {
    const r = await env.runChange('Add a notes page');
    assert.equal(r.last.type, 'done', JSON.stringify(r.last));
    assert.equal(r.last.data.summary, 'Added a note page and fixed a start-up problem.');
    const types = r.events.map((e) => e.type);
    assert.equal(types.filter((t) => t === 'repair').length, 1);
    assert.ok(types.indexOf('repair') < types.indexOf('promoting'));
    assert.deepEqual(r.events.find((e) => e.type === 'repair').data, { attempt: 1 });
    assert.equal(env.fake.requests.length, 2);
    assert.equal((await env.versions()).length, 2);
    assert.ok(fs.readFileSync(path.join(env.appDir, 'server.js'), 'utf8').includes('// repaired'));
    assert.equal((await request(`${env.base}/health`)).status, 200, 'the repaired version is serving');
    assert.equal((await request(`${env.base}/note.txt`)).status, 200);
    assert.deepEqual(env.workspaces(), []);
    assert.ok(!JSON.stringify(r.events).includes(AI_KEY));
    assert.equal((await env.status()).budget.used, 300, 'both calls are in the ledger');
  } finally {
    await env.close();
  }
});

test('a change that is still broken after the repair is discarded: the live app never changed, and the user is told why', async () => {
  const env = await startEnv({ repair: true, script: [BREAK, BREAK, FIX] });
  try {
    const before = fs.readFileSync(path.join(env.appDir, 'server.js'), 'utf8');
    const r = await env.runChange('Add a notes page');
    assert.equal(r.last.type, 'failed');
    assert.equal(r.last.data.code, 'verify_failed');
    assert.match(r.last.data.message, /automatic repair/i);
    assert.match(r.last.data.message, /your app was not changed/i);
    assert.equal(env.fake.requests.length, 2, 'never a third try');
    assert.equal(fs.readFileSync(path.join(env.appDir, 'server.js'), 'utf8'), before);
    assert.equal((await env.versions()).length, 1);
    assert.equal((await request(`${env.base}/health`)).status, 200, 'the old version kept serving');
    assert.deepEqual(env.workspaces(), []);
    assert.equal((await env.status()).change, null);
  } finally {
    await env.close();
  }
});

test('with AUTO_REPAIR off the same change fails at once, with one AI call', async () => {
  const env = await startEnv({ repair: false, script: [BREAK, FIX] });
  try {
    const r = await env.runChange('Add a notes page');
    assert.equal(r.last.type, 'failed');
    assert.equal(r.last.data.code, 'verify_failed');
    assert.equal(env.fake.requests.length, 1);
    assert.equal(r.events.filter((e) => e.type === 'repair').length, 0);
  } finally {
    await env.close();
  }
});

test('with review mode on, the repaired change waits for approval like any other, and nothing is live before that', async () => {
  const env = await startEnv({ repair: true, review: true, script: [BREAK, FIX] });
  try {
    const before = fs.readFileSync(path.join(env.appDir, 'server.js'), 'utf8');
    const res = await env.submit('Add a notes page');
    const { id } = JSON.parse(res.body);
    await waitFor(async () => (await env.status()).change?.phase === 'review', { timeout: 40000, what: 'the repaired change to reach review' });
    assert.equal(fs.readFileSync(path.join(env.appDir, 'server.js'), 'utf8'), before, 'not live yet');
    const review = JSON.parse((await request(`${env.cbase}/api/review`, { headers: env.auth })).body).review;
    assert.equal(review.summary, 'Added a note page and fixed a start-up problem.');
    assert.ok(review.files.some((f) => f.path === 'public/note.txt'));
    const accepted = await request(`${env.cbase}/api/review/accept`, { method: 'POST', headers: { ...env.auth, ...JSON_HEADERS, Origin: env.cbase }, body: '{}' });
    assert.equal(accepted.status, 200, accepted.body);
    assert.equal(JSON.parse(accepted.body).version.id, 2);
    assert.ok(id);
    assert.ok(fs.readFileSync(path.join(env.appDir, 'server.js'), 'utf8').includes('// repaired'));
  } finally {
    await env.close();
  }
});
