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
      scrollIntoView(opts) { this.scrolled = (this.scrolled ?? 0) + 1; this.scrollOpts = opts; },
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
  assert.equal(r.els.get('model-url-row').hidden, true);
  r.els.get('model-provider').value = 'openai';
  await r.els.get('model-provider').fire('change');
  assert.equal(r.els.get('model-url-row').hidden, false);
});

// ---------- the add form is always open, in two rows ----------
const htmlSource = fs.readFileSync(path.join(ROOT, 'console', 'index.html'), 'utf8');
const cssSource = fs.readFileSync(path.join(ROOT, 'console', 'console.css'), 'utf8');

test('there is no "Add a model" button, and the form is open from the start', () => {
  assert.ok(!/id="model-add"/.test(htmlSource), 'the button is gone');
  const form = /<form id="model-form"[^>]*>/.exec(htmlSource)[0];
  assert.ok(!/\shidden\b/.test(form), 'the form is not hidden');
});

test('the four fields come in two rows: name and provider, then model and key, with the address only when needed', () => {
  const at = (id) => htmlSource.indexOf(`id="${id}"`);
  const order = ['model-name', 'model-provider', 'model-url-row', 'model-model', 'model-key'].map(at);
  assert.ok(order.every((n) => n > 0), 'all fields are there');
  assert.deepEqual([...order].sort((a, b) => a - b), order, 'in reading order');
  assert.match(cssSource, /\.form-grid\s*\{[^}]*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*830px\)\)/);
  assert.match(cssSource, /\.form-grid\s+\.wide\s*\{[^}]*grid-column:\s*1\s*\/\s*-1/);
  assert.match(htmlSource, /id="model-url-row"[^>]*class="wide"|class="wide"[^>]*id="model-url-row"/, 'the address spans both columns');
  assert.match(htmlSource, /id="model-save"[\s\S]*id="model-cancel"/);
});

test('on a narrow screen the fields stack in one column', () => {
  assert.match(cssSource, /@media \(max-width: 640px\)[\s\S]*\.form-grid\s*\{[^}]*grid-template-columns:\s*1fr/);
});

test('the form starts in "Add a model" mode with empty fields', async () => {
  const r = run(PROFILES);
  assert.equal(r.els.get('model-form').hidden, false);
  assert.equal(r.els.get('model-form-title').textContent, 'Add a model');
  assert.equal(r.els.get('model-name').value, '');
  assert.equal(r.els.get('model-provider').value, 'anthropic');
  assert.equal(r.els.get('model-url-row').hidden, true);
  assert.equal(r.els.get('model-clear-row').hidden, true);
  assert.match(r.els.get('model-key-help').textContent, /paste the key/i);
});

test('Cancel clears what was typed, including the key, and the form stays open', async () => {
  const r = run(PROFILES);
  await r.refresh();
  r.els.get('model-name').value = 'Mine';
  r.els.get('model-model').value = 'some-model';
  r.els.get('model-key').value = 'typed-key-123456';
  await r.els.get('model-cancel').fire('click');
  assert.equal(r.els.get('model-name').value, '');
  assert.equal(r.els.get('model-model').value, '');
  assert.equal(r.els.get('model-key').value, '');
  assert.equal(r.els.get('model-form').hidden, false);
  assert.equal(r.els.get('model-form-title').textContent, 'Add a model');
});

test('Edit loads a saved model into the same form and brings it into view; Cancel goes back to adding', async () => {
  const r = run(PROFILES);
  await r.refresh();
  const edit = r.els.get('models-list').children[1].children[2].children[2];
  await edit.fire('click');
  assert.equal(r.els.get('model-form-title').textContent, 'Edit Groq');
  assert.equal(r.els.get('model-name').value, 'Groq');
  assert.equal(r.els.get('model-clear-row').hidden, false);
  assert.equal(r.els.get('model-form').scrolled, 1, 'the form is scrolled into view');
  await r.els.get('model-cancel').fire('click');
  assert.equal(r.els.get('model-form-title').textContent, 'Add a model');
  assert.equal(r.els.get('model-name').value, '');
  assert.equal(r.els.get('model-clear-row').hidden, true);
});

test('adding works from the open form, then the form resets ready for the next one', async () => {
  const r = run(PROFILES, { respond: (url, opts) => (opts.method === 'POST' && url === '/api/models' ? { status: 201, body: { profile: PROFILES[1], profiles: PROFILES } } : null) });
  await r.refresh();
  r.els.get('model-name').value = 'New one';
  r.els.get('model-model').value = 'claude-x';
  r.els.get('model-key').value = 'typed-key-123456';
  await r.els.get('model-form').fire('submit');
  const post = r.calls.find((c) => c.method === 'POST' && c.url === '/api/models');
  assert.equal(JSON.parse(post.body).name, 'New one');
  assert.equal(JSON.parse(post.body).apiKey, 'typed-key-123456');
  assert.equal(r.els.get('model-name').value, '');
  assert.equal(r.els.get('model-key').value, '');
  assert.match(r.els.get('models-message').textContent, /added/i);
});

test('after saving an edit the form goes back to adding', async () => {
  const r = run(PROFILES, { respond: (url, opts) => (opts.method === 'PUT' ? { status: 200, body: { profile: PROFILES[1], profiles: PROFILES } } : null) });
  await r.refresh();
  await r.els.get('models-list').children[1].children[2].children[2].fire('click');
  await r.els.get('model-form').fire('submit');
  assert.equal(r.els.get('model-form-title').textContent, 'Add a model');
  assert.equal(r.els.get('model-name').value, '');
});

test('when a save is refused, what was typed stays (except the key) so it can be fixed', async () => {
  const r = run(PROFILES, { respond: (url, opts) => (opts.method === 'POST' && url === '/api/models' ? { status: 400, body: { error: { message: 'The model name is not valid.' } } } : null) });
  await r.refresh();
  r.els.get('model-name').value = 'Keep me';
  r.els.get('model-model').value = 'bad model';
  r.els.get('model-key').value = 'typed-key-123456';
  await r.els.get('model-form').fire('submit');
  assert.equal(r.els.get('model-name').value, 'Keep me');
  assert.equal(r.els.get('model-model').value, 'bad model');
  assert.equal(r.els.get('model-key').value, '');
});

test('if the model being edited disappears from the list, the form goes back to adding', async () => {
  let profiles = PROFILES;
  const r = run(PROFILES, { respond: (url, opts) => (!opts.method || opts.method === 'GET' ? { status: 200, body: { activeId: 'default', problem: null, profiles } } : null) });
  await r.refresh();
  await r.els.get('models-list').children[1].children[2].children[2].fire('click');
  assert.equal(r.els.get('model-form-title').textContent, 'Edit Groq');
  profiles = [PROFILES[0]];
  await r.refresh();
  assert.equal(r.els.get('model-form-title').textContent, 'Add a model');
});

// ---------- which fields are required, and which are not ----------
test('the form marks the mandatory fields with * and the optional ones, and explains the marks', () => {
  const formHtml = /<form id="model-form"[\s\S]*?<\/form>/.exec(htmlSource)[0];
  const labelOf = (inputId) => new RegExp(`<label[^>]*>(?:(?!</label>)[\\s\\S])*id="${inputId}"(?:(?!</label>)[\\s\\S])*</label>`).exec(formHtml)[0];
  for (const id of ['model-name', 'model-provider', 'model-model']) assert.match(labelOf(id), /class="req"/, `${id} is marked required`);
  assert.match(labelOf('model-url'), /class="opt"[^>]*>\(optional/i, 'the address is marked optional');
  assert.match(labelOf('model-key'), /id="model-key-flag"/, 'the key marker is filled in by the script');
  assert.match(formHtml, /class="legend"[^>]*>[^<]*(?:<[^>]+>[^<]*)*required/i, 'a legend explains the star');
});

const flag = (r) => r.els.get('model-key-flag');
const isRequired = (r) => flag(r).textContent === '*' && /\breq\b/.test(flag(r).className) && r.els.get('model-key').required === true;
const isOptional = (r, text) => /\bopt\b/.test(flag(r).className) && text.test(flag(r).textContent) && r.els.get('model-key').required === false;

test('for Anthropic the API key is required', async () => {
  const r = run(PROFILES);
  await r.refresh();
  assert.ok(isRequired(r));
});

test('for an OpenAI-compatible provider at a hosted address the API key is required, and blank means OpenAI so it is required too', async () => {
  const r = run(PROFILES);
  await r.refresh();
  r.els.get('model-provider').value = 'openai';
  await r.els.get('model-provider').fire('change');
  assert.ok(isRequired(r), 'blank address is OpenAI');
  r.els.get('model-url').value = 'https://api.groq.com/openai/v1';
  await r.els.get('model-url').fire('input');
  assert.ok(isRequired(r));
});

test('for a server on this computer the API key is optional, and look-alike addresses do not count', async () => {
  const r = run(PROFILES);
  await r.refresh();
  r.els.get('model-provider').value = 'openai';
  await r.els.get('model-provider').fire('change');
  for (const local of ['http://localhost:11434/v1', 'http://127.0.0.1:8080/v1', 'http://[::1]:1234/v1', 'http://localhost/v1', 'HTTP://LOCALHOST:1/v1']) {
    r.els.get('model-url').value = local;
    await r.els.get('model-url').fire('input');
    assert.ok(isOptional(r, /optional for a server on this computer/i), local);
  }
  for (const fake of ['http://localhost.evil.com/v1', 'http://localhost@evil.com/', 'http://evil.com/localhost', 'http://127.0.0.1.evil.com/', 'https://localhostx/v1', 'localhost:11434']) {
    r.els.get('model-url').value = fake;
    await r.els.get('model-url').fire('input');
    assert.ok(isRequired(r), fake);
  }
});

test('the key marker follows the provider: switching back to Anthropic makes the key required again', async () => {
  const r = run(PROFILES);
  await r.refresh();
  r.els.get('model-provider').value = 'openai';
  r.els.get('model-url').value = 'http://localhost:11434/v1';
  await r.els.get('model-provider').fire('change');
  assert.ok(isOptional(r, /optional/i));
  r.els.get('model-provider').value = 'anthropic';
  await r.els.get('model-provider').fire('change');
  assert.ok(isRequired(r), 'an Anthropic profile can never have an address, so a hosted key is needed');
});

test('editing a model that has a saved key makes the key optional: leave it blank to keep it', async () => {
  const r = run(PROFILES);
  await r.refresh();
  await r.els.get('models-list').children[1].children[2].children[2].fire('click');
  assert.ok(isOptional(r, /leave blank to keep the saved key/i));
});

test('editing a model with no saved key still requires one', async () => {
  const noKey = [PROFILES[0], { ...PROFILES[1], keySet: false, keyHint: '' }];
  const r = run(noKey);
  await r.refresh();
  await r.els.get('models-list').children[1].children[2].children[2].fire('click');
  assert.ok(isRequired(r));
});

test('changing the provider or the address of a model with a saved key makes the key required again, and changing it back undoes that', async () => {
  const r = run(PROFILES);
  await r.refresh();
  await r.els.get('models-list').children[1].children[2].children[2].fire('click');
  assert.ok(isOptional(r, /leave blank/i));
  r.els.get('model-url').value = 'https://api.other.example/v1';
  await r.els.get('model-url').fire('input');
  assert.ok(isRequired(r), 'a saved key is never sent to a new place without typing it again');
  r.els.get('model-url').value = 'https://api.groq.com/openai/v1';
  await r.els.get('model-url').fire('input');
  assert.ok(isOptional(r, /leave blank/i));
  r.els.get('model-provider').value = 'anthropic';
  await r.els.get('model-provider').fire('change');
  assert.ok(isRequired(r));
});

test('Cancel puts the key marker back to the add-mode one', async () => {
  const r = run(PROFILES);
  await r.refresh();
  await r.els.get('models-list').children[1].children[2].children[2].fire('click');
  assert.ok(isOptional(r, /leave blank/i));
  await r.els.get('model-cancel').fire('click');
  assert.ok(isRequired(r));
});

test('the star, the optional tag and the legend have their own styles', () => {
  assert.match(cssSource, /\.req\s*\{[^}]*color:/);
  assert.match(cssSource, /\.opt\s*\{[^}]*color:/);
  assert.match(cssSource, /\.legend\s*\{/);
});

// ---------- the form fills the page; each field is at most 830px; labels sit right above their boxes ----------
const ruleBody = (selector) => {
  const at = cssSource.indexOf(`${selector} {`);
  assert.ok(at >= 0, `rule ${selector} exists`);
  return cssSource.slice(at, cssSource.indexOf('}', at));
};

test('the form fills the width of the page: it has no width cap of its own', () => {
  assert.ok(!/max-width/.test(ruleBody('#model-form')), 'no max-width on the form');
  assert.match(ruleBody('#model-form'), /width:\s*100%|display:\s*grid/);
});

test('each field is at most 830px wide, shrinking on a smaller window, and the buttons line up with the fields', () => {
  assert.match(ruleBody('.form-grid'), /repeat\(2,\s*minmax\(0,\s*830px\)\)/);
  assert.match(ruleBody('.form-footer'), /max-width:\s*calc\(830px \* 2 \+ 0\.9rem\)/, 'the footer ends where the second field ends');
  assert.match(ruleBody('.form-grid input[type="text"], .form-grid input[type="password"], .form-grid select'), /width:\s*100%/);
});

test('the label text and its star share one line: the label holds one text block and the box', () => {
  const formHtml = /<form id="model-form"[\s\S]*?<\/form>/.exec(htmlSource)[0];
  for (const text of ['Name', 'Provider', 'Model']) {
    assert.match(formHtml, new RegExp(`<span class="lbl">${text} <span class="req">\\*</span></span>`), `${text}: text and star together`);
  }
  assert.match(formHtml, /<span class="lbl">API key <span id="model-key-flag" class="req">\*<\/span><\/span>/);
  assert.match(formHtml, /<span class="lbl">Address <span class="opt">\(optional: blank means OpenAI\)<\/span><\/span>/);
});

test('"Remove the saved key" really stays hidden until a model with a saved key is edited', () => {
  assert.match(cssSource, /#model-form \[hidden\]\s*\{[^}]*display:\s*none\s*!important/, 'nothing in the form can override the hidden attribute');
});
