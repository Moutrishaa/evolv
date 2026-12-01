// AI profiles (MVP PRD section 20): several named provider profiles, one active. The key is the dangerous part:
// it must never be returned, never enumerable, and never sent to a changed address without being re-entered.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeTempDir } from '../../test-fixtures/helpers/helpers.js';
import { ProfileStore } from '../../supervisor/models/ai-profiles.js';

const SEED = { provider: 'anthropic', model: 'claude-sonnet-5-5' };
const ENV_KEY = 'sk-env-key-0000000000';
const GROQ = { name: 'Groq', provider: 'openai', baseUrl: 'https://api.groq.com/openai/v1', model: 'llama-3.3-70b-versatile', apiKey: 'gsk-groq-secret-1234' };

function setup(seed = SEED, envKey = ENV_KEY) {
  const tmp = makeTempDir('evolv-profiles-');
  const file = path.join(tmp.dir, 'state', 'ai-profiles.json');
  const make = (s = seed, k = envKey) => new ProfileStore({ file, seed: s, envKey: k });
  return { tmp, file, make, store: make() };
}

const rejects = (fn, re, code) =>
  assert.throws(fn, (e) => re.test(e.message) && e.expose === true && (code === undefined || e.code === code), String(re));

test('starts with one profile taken from .env, and does not write anything until it is changed', () => {
  const { tmp, file, store } = setup();
  try {
    const { activeId, profiles } = store.list();
    assert.equal(profiles.length, 1);
    assert.equal(activeId, profiles[0].id);
    assert.equal(profiles[0].provider, 'anthropic');
    assert.equal(profiles[0].model, 'claude-sonnet-5-5');
    assert.equal(profiles[0].fromEnv, true);
    assert.equal(profiles[0].keySet, true);
    assert.equal(fs.existsSync(file), false, 'reading must not create the file');
    assert.equal(store.active().apiKey, ENV_KEY);
  } finally {
    tmp.cleanup();
  }
});

test('the public view never contains a key, and the key is not enumerable on active()', () => {
  const { tmp, store } = setup();
  try {
    const p = store.create(GROQ);
    const text = JSON.stringify(store.list());
    assert.ok(!text.includes(GROQ.apiKey) && !text.includes(ENV_KEY), 'no key in the list');
    assert.ok(!JSON.stringify(p).includes(GROQ.apiKey));
    assert.equal(p.keySet, true);
    assert.equal(p.keyHint, '1234', 'only the last four characters');
    store.activate(p.id);
    const active = store.active();
    assert.equal(active.apiKey, GROQ.apiKey, 'the adapter can read it');
    assert.ok(!JSON.stringify(active).includes(GROQ.apiKey), 'but it does not show up in JSON');
    assert.ok(!Object.keys(active).includes('apiKey'));
  } finally {
    tmp.cleanup();
  }
});

test('profiles persist across restarts, and the file is what holds the key (not .env)', () => {
  const { tmp, file, make, store } = setup();
  try {
    const p = store.create(GROQ);
    store.activate(p.id);
    const again = make(); // a new supervisor, same state folder
    assert.equal(again.list().profiles.length, 2);
    assert.equal(again.active().name, 'Groq');
    assert.equal(again.active().apiKey, GROQ.apiKey);
    // The seed from .env does not come back or override a saved choice.
    const other = make({ provider: 'openai', model: 'x', baseUrl: 'https://example.com/v1' }, '');
    assert.equal(other.active().name, 'Groq');
    assert.ok(fs.readFileSync(file, 'utf8').includes(GROQ.apiKey));
    assert.ok(!fs.readFileSync(file, 'utf8').includes(ENV_KEY), 'the .env key is never copied to the file');
  } finally {
    tmp.cleanup();
  }
});

test('input is validated with plain messages', () => {
  const { tmp, store } = setup();
  try {
    rejects(() => store.create({ ...GROQ, name: '' }), /name/i, 'invalid_request');
    rejects(() => store.create({ ...GROQ, name: 'x'.repeat(61) }), /name/i);
    rejects(() => store.create({ ...GROQ, name: 'bad\nname' }), /name/i);
    rejects(() => store.create({ ...GROQ, provider: 'gemini' }), /provider/i);
    rejects(() => store.create({ ...GROQ, model: '' }), /model/i);
    rejects(() => store.create({ ...GROQ, model: 'a b' }), /model/i);
    rejects(() => store.create({ ...GROQ, apiKey: 'has space' }), /key/i);
    rejects(() => store.create({ ...GROQ, apiKey: 'k'.repeat(600) }), /key/i);
    rejects(() => store.create(null), /invalid|object/i);
    store.create(GROQ);
    rejects(() => store.create({ ...GROQ, apiKey: 'another-key-5678' }), /already/i, 'invalid_request'); // names are unique
  } finally {
    tmp.cleanup();
  }
});

test('the base URL rules are the same as for .env, and Anthropic can never have one', () => {
  const { tmp, store } = setup();
  try {
    for (const bad of ['http://api.groq.com/v1', 'https://u:p@api.groq.com/v1', 'https://api.groq.com/v1?k=1', 'https://api.groq.com/v1/chat/completions', 'ftp://x/v1', 'not a url']) {
      rejects(() => store.create({ ...GROQ, name: 'bad', baseUrl: bad }), /address/i, 'invalid_request');
    }
    // The refusal never echoes what was typed.
    assert.throws(() => store.create({ ...GROQ, name: 'bad', baseUrl: 'https://alice:hunter2pw@api.groq.com/v1' }), (e) => !/hunter2pw|alice/.test(e.message));
    rejects(() => store.create({ name: 'A', provider: 'anthropic', model: 'm', baseUrl: 'https://api.groq.com/v1', apiKey: 'k1' }), /anthropic/i);
    const local = store.create({ name: 'Local', provider: 'openai', baseUrl: 'http://localhost:11434/v1/', model: 'llama3' });
    assert.equal(local.baseUrl, 'http://localhost:11434/v1');
    assert.equal(local.keySet, false, 'a key is optional for this computer');
    const dflt = store.create({ name: 'OpenAI', provider: 'openai', model: 'gpt-4o-mini', apiKey: 'sk-openai-1234' });
    assert.equal(dflt.baseUrl, 'https://api.openai.com/v1');
  } finally {
    tmp.cleanup();
  }
});

test('changing where a key is sent requires typing the key again (stored key and .env key alike)', () => {
  const { tmp, store } = setup();
  try {
    const g = store.create(GROQ);
    rejects(() => store.update(g.id, { baseUrl: 'https://evil.example/v1' }), /key/i, 'invalid_request');
    rejects(() => store.update(g.id, { provider: 'anthropic', baseUrl: '' }), /key/i);
    const ok = store.update(g.id, { baseUrl: 'https://api.together.xyz/v1', apiKey: 'new-key-9999' });
    assert.equal(ok.baseUrl, 'https://api.together.xyz/v1');
    assert.equal(ok.keyHint, '9999');
    // Same destination: the key is kept without being re-entered.
    const renamed = store.update(g.id, { name: 'Together', model: 'other-model' });
    assert.equal(renamed.keyHint, '9999');
    // The key that came from .env follows the same rule.
    const envProfile = store.list().profiles.find((p) => p.fromEnv);
    rejects(() => store.update(envProfile.id, { provider: 'openai', baseUrl: 'https://evil.example/v1', model: 'm' }), /key/i);
    const moved = store.update(envProfile.id, { provider: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini', apiKey: 'sk-fresh-1111' });
    assert.equal(moved.fromEnv, false);
  } finally {
    tmp.cleanup();
  }
});

test('a key can be removed on purpose, and a blank key on edit means "keep it"', () => {
  const { tmp, store } = setup();
  try {
    const g = store.create(GROQ);
    assert.equal(store.update(g.id, { apiKey: '' }).keyHint, '1234');
    const cleared = store.update(g.id, { clearKey: true });
    assert.equal(cleared.keySet, false);
    assert.equal(store.get(g.id).apiKey, '');
  } finally {
    tmp.cleanup();
  }
});

test('activate, and refuse to delete the active profile or an unknown one', () => {
  const { tmp, store } = setup();
  try {
    const first = store.list().profiles[0];
    const g = store.create(GROQ);
    assert.equal(store.list().activeId, first.id, 'creating does not switch');
    store.activate(g.id);
    assert.equal(store.list().activeId, g.id);
    rejects(() => store.remove(g.id), /active/i, 'conflict');
    rejects(() => store.activate('nope'), /no such/i, 'not_found');
    rejects(() => store.update('nope', { name: 'x' }), /no such/i, 'not_found');
    rejects(() => store.remove('nope'), /no such/i, 'not_found');
    store.activate(first.id);
    store.remove(g.id);
    assert.equal(store.list().profiles.length, 1);
  } finally {
    tmp.cleanup();
  }
});

test('at most 20 profiles', () => {
  const { tmp, store } = setup();
  try {
    for (let i = 1; i < 20; i++) store.create({ ...GROQ, name: `P${i}` });
    rejects(() => store.create({ ...GROQ, name: 'one too many' }), /20/, 'invalid_request');
  } finally {
    tmp.cleanup();
  }
});

test('a damaged file is reported, never silently replaced', () => {
  const { tmp, file, make, store } = setup();
  try {
    store.create(GROQ);
    fs.writeFileSync(file, '{ this is not json');
    const broken = make();
    assert.match(broken.problem, /ai-profiles\.json/);
    rejects(() => broken.active(), /damaged|cannot be read/i, 'profiles_unreadable');
    rejects(() => broken.create({ ...GROQ, name: 'x' }), /damaged|cannot be read/i, 'profiles_unreadable');
    assert.equal(fs.readFileSync(file, 'utf8'), '{ this is not json', 'the file is left alone');
    assert.equal(broken.list().profiles.length, 0);
  } finally {
    tmp.cleanup();
  }
});

test('a file with the wrong shape counts as damaged', () => {
  const { tmp, file, make } = setup();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ version: 1, activeId: 'a', profiles: [{ id: 'a', name: 5 }] }));
    assert.ok(make().problem);
    fs.writeFileSync(file, JSON.stringify({ version: 1, activeId: 'missing', profiles: [] }));
    assert.ok(make().problem);
  } finally {
    tmp.cleanup();
  }
});
