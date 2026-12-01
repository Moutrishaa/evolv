// The Models tab in the console (MVP PRD section 20): served on the console origin only with the strict
// headers, written without innerHTML, and the key box is never filled from the server.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { startEnv } from '../../test-fixtures/helpers/env.js';
import { request, ROOT } from '../../test-fixtures/helpers/helpers.js';

const source = fs.readFileSync(path.join(ROOT, 'console', 'models.js'), 'utf8');
const KEY = 'ab'.repeat(32);

test('the page and models.js are served on the console origin with the strict headers, and not on the app origin', async () => {
  const env = await startEnv();
  try {
    const page = await request(`${env.cbase}/`);
    assert.match(page.body, /<script src="\/models\.js"><\/script>/);
    assert.match(page.body, /data-tab="models"/);
    const js = await request(`${env.cbase}/models.js`);
    assert.equal(js.status, 200);
    assert.match(js.headers['content-type'], /javascript/);
    assert.equal(js.headers['x-frame-options'], 'DENY');
    assert.match(js.headers['content-security-policy'], /frame-ancestors 'none'/);
    assert.equal(js.headers['x-content-type-options'], 'nosniff');
    assert.equal((await request(`${env.base}/models.js`)).headers['x-evolv-supervisor'], undefined, 'the app origin does not serve it');
    assert.equal((await request(`${env.base}/_evolv/models.js`)).status, 404);
  } finally {
    await env.close();
  }
});

test('models.js writes server text with textContent only, and holds no cookies or storage of keys', () => {
  const code = source.replace(/^\s*\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function/.test(code));
  assert.ok(!/document\.cookie|localStorage|sessionStorage/.test(code));
});

/** Runs models.js against a stub page and a scripted fetch. */
function run(profiles, { respond } = {}) {
  const calls = [];
  const make = (id) => {
    const listeners = {};
    return {
      id, children: [], hidden: false, disabled: false, textContent: '', value: '', checked: false, className: '', title: '', type: '',
      addEventListener(type, fn) { (listeners[type] ??= []).push(fn); },
      async fire(type, ev = { preventDefault() {} }) { for (const fn of listeners[type] ?? []) await fn(ev); },
      append(...c) { this.children.push(...c); },
      replaceChildren(...c) { this.children = c; },
      focus() {},
    };
  };
  const els = new Map();
  const doc = {
    getElementById: (id) => (els.has(id) ? els.get(id) : (els.set(id, make(id)), els.get(id))),
    createElement: () => make('x'),
  };
  const sandbox = {
    document: doc,
    globalThis: undefined,
    LoginNeeded: class extends Error {},
    currentKey: () => KEY,
    confirm: () => true,
    fetch: async (url, opts) => {
      calls.push({ url, method: opts.method, headers: opts.headers, body: opts.body });
      const r = respond ? respond(url, opts) : null;
      if (r) return { ok: r.status < 400, status: r.status, json: async () => r.body };
      return { ok: true, status: 200, json: async () => ({ activeId: profiles[0].id, problem: null, profiles }) };
    },
    console,
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(source, sandbox);
  return { els, calls, doc, refresh: () => sandbox.refreshModels() };
}

const texts = (node) => [node.textContent, ...(node.children ?? []).flatMap(texts)].join(' ');
const PROFILES = [
  { id: 'default', name: 'From .env', provider: 'anthropic', baseUrl: null, host: 'api.anthropic.com', model: 'claude-sonnet-5-5', fromEnv: true, keySet: true, keyHint: '', active: true },
  { id: 'g1', name: 'Groq', provider: 'openai', baseUrl: 'https://api.groq.com/openai/v1', host: 'api.groq.com', model: 'llama-3.3-70b-versatile', fromEnv: false, keySet: true, keyHint: '1234', active: false },
];

test('the list shows each profile with its model, host and key status, and sends the token', async () => {
  const r = run(PROFILES);
  await r.refresh();
  const list = r.els.get('models-list');
  assert.equal(list.children.length, 2);
  const all = texts(list);
  assert.match(all, /From \.env/);
  assert.match(all, /In use/);
  assert.match(all, /requests go to api\.groq\.com/);
  assert.match(all, /key saved \(ends in 1234\)/);
  assert.match(all, /key from the \.env file/);
  assert.equal(r.calls[0].headers.Authorization, 'Bearer ' + KEY);
  assert.equal(r.calls[0].url, '/api/models');
});

test('editing never fills the key box, and saving sends only what was typed, then empties the box', async () => {
  const r = run(PROFILES, { respond: (url, opts) => (opts.method === 'PUT' ? { status: 200, body: { profile: PROFILES[1], profiles: PROFILES } } : null) });
  await r.refresh();
  // Press "Edit" on the second profile: its buttons are Make active, Test, Edit, Delete.
  const edit = r.els.get('models-list').children[1].children[2].children[2];
  assert.equal(edit.textContent, 'Edit');
  await edit.fire('click');
  assert.equal(r.els.get('model-key').value, '', 'the key box starts empty');
  assert.equal(r.els.get('model-name').value, 'Groq');
  assert.equal(r.els.get('model-url').value, 'https://api.groq.com/openai/v1');
  r.els.get('model-model').value = 'other-model';
  await r.els.get('model-form').fire('submit');
  const put = r.calls.find((c) => c.method === 'PUT');
  assert.equal(put.url, '/api/models/g1');
  const body = JSON.parse(put.body);
  assert.equal(body.model, 'other-model');
  assert.equal('apiKey' in body, false, 'no key typed, so none sent: the saved one is kept');
  assert.equal(r.els.get('model-key').value, '');

  // Typing a key sends it once, and the box is emptied afterwards.
  await edit.fire('click');
  r.els.get('model-key').value = 'new-secret-key-0000';
  await r.els.get('model-form').fire('submit');
  const second = JSON.parse(r.calls.filter((c) => c.method === 'PUT')[1].body);
  assert.equal(second.apiKey, 'new-secret-key-0000');
  assert.equal(r.els.get('model-key').value, '');
});

test('a server refusal is shown as plain text and the typed key is still cleared', async () => {
  const r = run(PROFILES, { respond: (url, opts) => (opts.method === 'POST' && url === '/api/models' ? { status: 400, body: { error: { code: 'invalid_request', message: 'The model name is not valid.' } } } : null) });
  await r.refresh();
  await r.els.get('model-add').fire('click');
  r.els.get('model-name').value = 'X';
  r.els.get('model-model').value = 'bad model';
  r.els.get('model-key').value = 'typed-key-123456';
  await r.els.get('model-form').fire('submit');
  assert.equal(r.els.get('models-message').textContent, 'The model name is not valid.');
  assert.equal(r.els.get('models-message').className, 'problem');
  assert.equal(r.els.get('model-key').value, '');
});

test('the address box is only shown for an OpenAI-compatible provider', async () => {
  const r = run(PROFILES);
  await r.refresh();
  await r.els.get('model-add').fire('click');
  assert.equal(r.els.get('model-url-row').hidden, true);
  r.els.get('model-provider').value = 'openai';
  await r.els.get('model-provider').fire('change');
  assert.equal(r.els.get('model-url-row').hidden, false);
});
