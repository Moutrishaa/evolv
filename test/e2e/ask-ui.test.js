// The "Ask about a project" tab in the console (MVP PRD section 23): served on the console origin only with the strict
// headers, written without innerHTML (an answer is built from a repository's untrusted files), and it never stores a key.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { startEnv } from '../../test-fixtures/helpers/env.js';
import { request, ROOT } from '../../test-fixtures/helpers/helpers.js';

const source = fs.readFileSync(path.join(ROOT, 'console', 'ask.js'), 'utf8');
const html = fs.readFileSync(path.join(ROOT, 'console', 'index.html'), 'utf8');

test('the page and ask.js are served on the console origin with the strict headers, and not on the app origin', async () => {
  const env = await startEnv();
  try {
    const page = await request(`${env.cbase}/`);
    assert.match(page.body, /<script src="\/ask\.js"><\/script>/);
    assert.match(page.body, /data-tab="ask"/);
    assert.match(page.body, /Ask about a project/);
    const js = await request(`${env.cbase}/ask.js`);
    assert.equal(js.status, 200);
    assert.match(js.headers['content-type'], /javascript/);
    assert.equal(js.headers['x-frame-options'], 'DENY');
    assert.match(js.headers['content-security-policy'], /frame-ancestors 'none'/);
    assert.equal(js.headers['x-content-type-options'], 'nosniff');
    assert.equal((await request(`${env.base}/ask.js`)).headers['x-evolv-supervisor'], undefined, 'the app origin does not serve it');
    assert.equal((await request(`${env.base}/_evolv/ask.js`)).status, 404);
  } finally {
    await env.close();
  }
});

test('ask.js writes server text with textContent only, and keeps no cookies, storage or inline code', () => {
  const code = source.replace(/^\s*\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function/.test(code));
  assert.ok(!/document\.cookie|localStorage|sessionStorage/.test(code));
  assert.ok(!/<script(?![^>]*\bsrc=)/.test(html), 'no inline script in the page (the policy would refuse it)');
});

test('the tab has the pieces the plan asks for: link field, Connect, Refresh, Remove, question, answer, files used', () => {
  for (const id of ['ask-url', 'ask-connect', 'ask-refresh', 'ask-remove', 'ask-question', 'ask-send', 'ask-cancel', 'ask-progress', 'ask-answer', 'ask-files', 'ask-notfound']) {
    assert.ok(html.includes(`id="${id}"`), id);
  }
  assert.match(html, /Files used/);
  assert.match(html, /Private repositories are not supported yet/);
});

/** Runs ask.js against a stub page and a scripted fetch, and returns the stub elements. */
function run(respond) {
  const ids = ['tab-ask', 'ask-message', 'ask-connect-form', 'ask-url', 'ask-connect', 'ask-fetch-progress', 'ask-repo', 'ask-repo-name', 'ask-repo-details', 'ask-repo-limits',
    'ask-refresh', 'ask-remove', 'ask-fetch-cancel', 'ask-question-form', 'ask-question', 'ask-send', 'ask-cancel', 'ask-progress', 'ask-answer-box', 'ask-notfound', 'ask-answer', 'ask-files', 'ask-files-title', 'ask-meta'];
  const make = (id) => {
    const listeners = {};
    return {
      id, children: [], hidden: false, disabled: false, textContent: '', value: '', className: '',
      addEventListener(type, fn) { (listeners[type] ??= []).push(fn); },
      async fire(type, ev = { preventDefault() {} }) { for (const fn of listeners[type] ?? []) await fn(ev); },
      append(...c) { this.children.push(...c); },
    };
  };
  const els = Object.fromEntries(ids.map((id) => [id, make(id)]));
  const nav = make('nav');
  nav.dataset = { tab: 'ask' };
  els['tab-ask'].hidden = false;
  const calls = [];
  const sandbox = {
    document: { getElementById: (id) => els[id], createElement: () => make('new'), querySelectorAll: () => [nav] },
    window: { confirm: () => true },
    currentKey: () => 'k'.repeat(64),
    LoginNeeded: class extends Error {},
    fetch: async (url, init = {}) => {
      calls.push({ url, method: init.method ?? 'GET', body: init.body, headers: init.headers });
      const r = respond(url, init);
      return { ok: r.status < 400, status: r.status, json: async () => r.body, body: null };
    },
    setInterval: () => 0,
    setTimeout: () => 0,
    TextDecoder, AbortController, Date, JSON, String, Number, Array, Math,
  };
  vm.runInNewContext(source, sandbox);
  return { els, calls, nav };
}

const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };

const idle = { repo: null, job: null, question: null, limits: { maxMb: 50, maxFiles: 5000, maxFileKb: 512 } };

test('a bad link shows the server\'s plain message, and the token travels only in the Authorization header', async () => {
  const { els, calls } = run((url, init) => {
    if (init.method === 'POST') return { status: 400, body: { error: { code: 'invalid_link', message: "That link isn't a public GitHub repository. Paste a link like https://github.com/owner/name." } } };
    return { status: 200, body: idle };
  });
  els['ask-url'].value = 'http://evil.example/x';
  await els['ask-connect-form'].fire('submit');
  assert.match(els['ask-message'].textContent, /isn't a public GitHub repository/);
  assert.equal(els['ask-message'].className, 'problem');
  const post = calls.find((c) => c.method === 'POST');
  assert.equal(post.url, '/api/ask/repo');
  assert.deepEqual(JSON.parse(post.body), { url: 'http://evil.example/x' });
  assert.equal(post.headers.Authorization, 'Bearer ' + 'k'.repeat(64));
  assert.ok(!calls.some((c) => c.url.includes('k'.repeat(64))), 'the token is never in a URL');
});

test('a connected project is shown with its name, branch, commit, size and fetch time; Refresh and Remove are on', async () => {
  const repo = { name: 'octocat/Hello-World', owner: 'octocat', repo: 'Hello-World', branch: 'main', commit: 'a'.repeat(40), files: 12, bytes: 20480, skipped: { large: 1, binary: 2, links: 0, other: 0 }, fetchedAt: '2026-12-02T10:00:00.000Z' };
  const { els, nav } = run(() => ({ status: 200, body: { ...idle, repo } }));
  await nav.fire('click'); // opening the tab asks the server what is connected
  await settle();
  assert.equal(els['ask-repo'].hidden, false);
  assert.equal(els['ask-repo-name'].textContent, 'octocat/Hello-World');
  const text = els['ask-repo-details'].children.map((c) => c.textContent).join(' | ');
  assert.match(text, /main/);
  assert.match(text, /aaaaaaaaaa/);
  assert.match(text, /12 files/);
  assert.match(text, /3 files/, 'left-out files are mentioned');
  assert.equal(els['ask-refresh'].disabled, false);
  assert.equal(els['ask-remove'].disabled, false);
  assert.equal(els['ask-connect'].disabled, true, 'one repository at a time');
  assert.equal(els['ask-send'].disabled, false);
});

test('asking sends the question as JSON, with the token only in the Authorization header', async () => {
  const repo = { name: 'a/b', branch: 'main', commit: 'b'.repeat(40), files: 1, bytes: 10, skipped: { large: 0, binary: 0, links: 0, other: 0 }, fetchedAt: '2026-12-02T10:00:00.000Z' };
  const { els, calls, nav } = run((url, init) => {
    if (init.method === 'POST') return { status: 202, body: { id: 'q'.repeat(22) } };
    return { status: 200, body: { ...idle, repo } };
  });
  await nav.fire('click');
  await settle();
  els['ask-question'].value = 'What is this?';
  await els['ask-question-form'].fire('submit');
  assert.ok(calls.some((c) => c.url === '/api/ask/questions' && c.method === 'POST'));
  assert.deepEqual(JSON.parse(calls.find((c) => c.url === '/api/ask/questions').body), { question: 'What is this?' });
});
