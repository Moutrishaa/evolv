// MVP PRD section 20 end to end: AI profiles over the console API. A real supervisor and a fake AI server.
// The API key is the thing to protect: it must never appear in any answer, and a profile can be used for a
// change only through the same runner, so switching is refused while a change is running.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startEnv, changeScript, AI_KEY } from '../../test-fixtures/helpers/env.js';
import { request, waitFor } from '../../test-fixtures/helpers/helpers.js';
import { reply, textBlock, httpError } from '../../test-fixtures/fakes/fake-provider.js';

const JSON_HEADERS = { 'Content-Type': 'application/json' };
const call = (env, method, p, body, { headers = {}, origin = env.cbase } = {}) =>
  request(`${env.cbase}/api${p}`, { method, headers: { ...env.auth, ...(method === 'GET' ? {} : { ...JSON_HEADERS, Origin: origin }), ...headers }, ...(method === 'GET' || method === 'DELETE' ? {} : { body: JSON.stringify(body ?? {}) }) });
const json = (r) => JSON.parse(r.body);
const SECOND = { name: 'Second', provider: 'anthropic', model: 'model-b', apiKey: AI_KEY };

test('GET /models lists the .env profile, and no key is ever in an answer', async () => {
  const env = await startEnv();
  try {
    const r = await call(env, 'GET', '/models');
    assert.equal(r.status, 200);
    const b = json(r);
    assert.equal(b.profiles.length, 1);
    assert.equal(b.profiles[0].fromEnv, true);
    assert.equal(b.profiles[0].keySet, true);
    assert.equal(b.activeId, b.profiles[0].id);
    assert.ok(!r.body.includes(AI_KEY), 'the .env key is not in the answer');
    const created = await call(env, 'POST', '/models', SECOND);
    assert.equal(created.status, 201);
    assert.ok(!created.body.includes(AI_KEY));
    assert.equal(json(created).profile.keySet, true);
    assert.ok(!(await call(env, 'GET', '/models')).body.includes(AI_KEY));
    assert.ok(!(await call(env, 'GET', '/status')).body.includes(AI_KEY));
  } finally {
    await env.close();
  }
});

test('the Models routes need the token and the console Origin, and do not exist on the app origin', async () => {
  const env = await startEnv();
  try {
    assert.equal((await request(`${env.cbase}/api/models`)).status, 401);
    assert.equal((await call(env, 'POST', '/models', SECOND, { origin: 'http://evil.example' })).status, 403);
    assert.equal((await call(env, 'POST', '/models', SECOND, { origin: env.base })).status, 403, 'the app origin is not the console origin');
    assert.equal((await request(`${env.cbase}/api/models`, { method: 'POST', headers: { ...JSON_HEADERS, Authorization: 'Bearer ' + 'a'.repeat(64), Origin: env.cbase }, body: '{}' })).status, 401);
    for (const [method, p] of [['GET', '/models'], ['POST', '/models'], ['PUT', '/models/default'], ['DELETE', '/models/default'], ['POST', '/models/default/activate'], ['POST', '/models/default/test']]) {
      const r = await request(`${env.base}/_evolv/api${p}`, { method, headers: { ...JSON_HEADERS, Origin: env.base, ...env.auth }, body: method === 'GET' ? undefined : '{}' });
      assert.equal(r.status, 404, `${method} ${p} on the app origin`);
    }
    assert.equal(json(await call(env, 'GET', '/models')).profiles.length, 1, 'nothing was created by those calls');
  } finally {
    await env.close();
  }
});

test('add, edit, activate and delete, with plain errors', async () => {
  const env = await startEnv();
  try {
    const bad = await call(env, 'POST', '/models', { ...SECOND, provider: 'nope' });
    assert.equal(bad.status, 400);
    assert.equal(json(bad).error.code, 'invalid_request');
    const { profile } = json(await call(env, 'POST', '/models', SECOND));
    assert.equal(json(await call(env, 'GET', '/models')).activeId !== profile.id, true, 'adding does not switch');
    const edited = await call(env, 'PUT', `/models/${profile.id}`, { model: 'model-c' });
    assert.equal(edited.status, 200);
    assert.equal(json(edited).profile.model, 'model-c');
    assert.equal((await call(env, 'PUT', '/models/nope', { model: 'x' })).status, 404);

    assert.equal((await call(env, 'POST', `/models/${profile.id}/activate`)).status, 200);
    assert.equal(json(await call(env, 'GET', '/models')).activeId, profile.id);
    const del = await call(env, 'DELETE', `/models/${profile.id}`);
    assert.equal(del.status, 409, 'the active profile can not be deleted');
    assert.equal(json(del).error.code, 'conflict');
    await call(env, 'POST', '/models/default/activate');
    assert.equal((await call(env, 'DELETE', `/models/${profile.id}`)).status, 200);
    assert.equal(json(await call(env, 'GET', '/models')).profiles.length, 1);
  } finally {
    await env.close();
  }
});

test('the active profile decides which model a change uses, and Status shows it', async () => {
  const env = await startEnv({ script: changeScript({ 'public/hello.txt': 'hi' }, 'Added a file.') });
  try {
    const { profile } = json(await call(env, 'POST', '/models', SECOND));
    await call(env, 'POST', `/models/${profile.id}/activate`);
    assert.equal((await env.status()).ai.model, 'model-b');
    assert.equal((await env.runChange('Add a file')).last.type, 'done');
    assert.equal(env.fake.requests.at(-1).body.model, 'model-b');
    // Back to the first profile: the next change uses its model.
    await call(env, 'POST', '/models/default/activate');
    env.fake.setScript(changeScript({ 'public/hello2.txt': 'hi' }, 'Added another.'));
    assert.equal((await env.runChange('Add another')).last.type, 'done');
    assert.equal(env.fake.requests.at(-1).body.model, 'claude-sonnet-5-5');
  } finally {
    await env.close();
  }
});

test('choices survive a restart: the saved file holds the profiles', async () => {
  const env = await startEnv();
  try {
    const { profile } = json(await call(env, 'POST', '/models', SECOND));
    await call(env, 'POST', `/models/${profile.id}/activate`);
    const file = path.join(env.root, 'state', 'ai-profiles.json');
    const text = fs.readFileSync(file, 'utf8');
    assert.ok(text.includes(AI_KEY), 'the key of a saved profile lives in state/ only');
    assert.ok(!fs.existsSync(path.join(env.appDir, 'ai-profiles.json')));
    assert.equal(JSON.parse(text).activeId, profile.id);
  } finally {
    await env.close();
  }
});

test('switching or editing is refused (busy) while a change is running', async () => {
  const env = await startEnv({ script: [reply([textBlock('thinking')], { delayMs: 1500, stop: 'end_turn' })] });
  try {
    const { profile } = json(await call(env, 'POST', '/models', SECOND));
    const res = await env.submit('Do something slow');
    assert.equal(res.status, 202);
    const act = await call(env, 'POST', `/models/${profile.id}/activate`);
    assert.equal(act.status, 409);
    assert.equal(json(act).error.code, 'busy');
    assert.equal((await call(env, 'PUT', `/models/${profile.id}`, { model: 'x' })).status, 409);
    assert.equal((await call(env, 'DELETE', `/models/${profile.id}`)).status, 409);
    assert.equal(json(await call(env, 'GET', '/models')).profiles.find((p) => p.id === profile.id).model, 'model-b', 'nothing changed');
    await call(env, 'POST', `/changes/${JSON.parse(res.body).id}/cancel`);
    await waitFor(async () => (await env.status()).change === null, { what: 'the change to end' });
  } finally {
    await env.close();
  }
});

test('a profile without a key is refused with a plain message before any AI call', async () => {
  const env = await startEnv();
  try {
    const { profile } = json(await call(env, 'POST', '/models', { name: 'No key', provider: 'anthropic', model: 'm' }));
    await call(env, 'POST', `/models/${profile.id}/activate`);
    const before = env.fake.requests.length;
    const res = await env.submit('Anything');
    assert.equal(res.status, 502);
    assert.match(json(res).error.message, /No key|no API key/i);
    assert.match(json(res).error.message, /Models tab/);
    assert.equal(env.fake.requests.length, before, 'no request was sent');
  } finally {
    await env.close();
  }
});

test('Test sends one small call, counts it in the ledger, and reports success or the provider\'s reason', async () => {
  const env = await startEnv({ script: [reply([textBlock('ok')], { stop: 'end_turn' })] });
  try {
    const before = (await env.status()).budget.used;
    const r = await call(env, 'POST', '/models/default/test');
    assert.equal(r.status, 200);
    const b = json(r);
    assert.equal(b.ok, true);
    assert.equal(b.tokens, 150);
    assert.equal((await env.status()).budget.used, before + 150);
    assert.equal(env.fake.requests.at(-1).body.tools, undefined, 'a tool-less call');

    env.fake.setScript([httpError(401, 'bad key')]);
    const wrong = json(await call(env, 'POST', '/models/default/test'));
    assert.equal(wrong.ok, false);
    assert.match(wrong.message, /key/i);
    assert.ok(!JSON.stringify(wrong).includes(AI_KEY));
    assert.equal((await call(env, 'POST', '/models/nope/test')).status, 404);
  } finally {
    await env.close();
  }
});

test('Test refuses when the token budget is spent, without any AI call', async () => {
  const env = await startEnv({ tokenBudget: 1, script: [reply([textBlock('ok')], { stop: 'end_turn' })] });
  try {
    // Spend the budget with one test call, then the second must be refused.
    await call(env, 'POST', '/models/default/test');
    const before = env.fake.requests.length;
    const r = await call(env, 'POST', '/models/default/test');
    assert.equal(r.status, 429);
    assert.equal(env.fake.requests.length, before);
  } finally {
    await env.close();
  }
});

test('a damaged profiles file blocks changes and editing, but Status and the console still work', async () => {
  const env = await startEnv({
    prepare: (dir) => {
      fs.mkdirSync(path.join(dir, 'state'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'state', 'ai-profiles.json'), '{ broken');
    },
  });
  try {
    assert.equal((await env.status()).app.state, 'running');
    assert.match((await env.status()).ai.provider, /unavailable/);
    const list = json(await call(env, 'GET', '/models'));
    assert.match(list.problem, /ai-profiles\.json/);
    assert.equal((await call(env, 'POST', '/models', SECOND)).status, 503);
    const res = await env.submit('Anything');
    assert.equal(res.status, 503);
    assert.equal(json(res).error.code, 'profiles_unreadable');
    assert.equal(fs.readFileSync(path.join(env.root, 'state', 'ai-profiles.json'), 'utf8'), '{ broken', 'left alone');
  } finally {
    await env.close();
  }
});
