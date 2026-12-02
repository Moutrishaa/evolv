// Ask about a project, Phase 2: how the token reaches git. Only in git's ENVIRONMENT (never in the arguments, a URL, a file
// or .git/config), scoped to https://github.com/, and scrubbed from every message that could leave.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fetchRepo, buildGitEnv, buildCloneArgs, ensureGitHome } from '../../supervisor/services/repo-fetch.js';
import { parseRepoLink } from '../../supervisor/services/repo-link.js';
import { makeLocalRepo, recordingSourceFor, readRecorded } from '../../test-fixtures/helpers/repos.js';
import { makeTempDir } from '../../test-fixtures/helpers/helpers.js';

const TOKEN = 'github_pat_11ABCDEF0123456789_abcdefghijklmnopqrstuvwxyzABCDEFGHIJ0123456789abcdefgh';
const BASIC = Buffer.from(`x-access-token:${TOKEN}`).toString('base64');
const LIMITS = { maxBytes: 5 * 1024 * 1024, maxFiles: 1000, maxFileBytes: 512 * 1024 };
const LINK = parseRepoLink('https://github.com/octocat/Secret-Project');

const cleanups = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()();
});

async function setup(mode = 'pass') {
  const repo = await makeLocalRepo({ 'README.md': '# private\n', 'src/a.js': 'a\n' });
  const tmp = makeTempDir('evolv-fetch-token-');
  cleanups.push(repo.cleanup, tmp.cleanup);
  const reposDir = path.join(tmp.dir, 'repos');
  fs.mkdirSync(reposDir);
  const record = path.join(tmp.dir, 'record.jsonl');
  const homeDir = path.join(reposDir, '.git-home');
  return {
    repo, record, reposDir, homeDir, dest: path.join(reposDir, 'job1'),
    fetch: (over = {}) => fetchRepo({ link: LINK, destRoot: path.join(reposDir, 'job1'), homeDir, limits: LIMITS, timeoutMs: 60_000, source: recordingSourceFor(repo, record, mode), ...over }),
    calls: () => readRecorded(record),
  };
}

test('with a token: it is in git\'s environment only, never in the arguments', async () => {
  const env = await setup();
  await env.fetch({ token: TOKEN });
  const [call] = env.calls();
  assert.ok(call, 'git was started');
  assert.ok(!JSON.stringify(call.argv).includes(TOKEN), 'the token is not in a command-line argument');
  assert.ok(!JSON.stringify(call.argv).includes(BASIC), 'nor its base64 form');
  assert.ok(!call.argv.some((a) => /x-access-token|Authorization|extraheader/i.test(a)), 'no header or user name on the command line');
  assert.equal(call.env.GIT_CONFIG_COUNT, '1');
  assert.equal(call.env.GIT_CONFIG_KEY_0, 'http.https://github.com/.extraHeader', 'scoped to https://github.com/ only');
  assert.equal(call.env.GIT_CONFIG_VALUE_0, `Authorization: Basic ${BASIC}`);
  assert.ok(!JSON.stringify(call.argv).includes('@github.com'), 'no credentials in a URL');
});

test('without a token: nothing about credentials is in the environment', async () => {
  const env = await setup();
  await env.fetch();
  const [call] = env.calls();
  for (const k of Object.keys(call.env)) assert.ok(!/^GIT_CONFIG_(COUNT|KEY|VALUE)/.test(k), k);
  assert.ok(!JSON.stringify(call.env).includes(BASIC));
});

test('the git environment never carries the AI key or any other secret, with or without a token', async () => {
  const saved = process.env.AI_API_KEY;
  process.env.AI_API_KEY = 'sk-ai-key-must-not-reach-git';
  process.env.GITHUB_TOKEN = 'ghp_environment_token_must_not_reach_git';
  try {
    const env = await setup();
    await env.fetch({ token: TOKEN });
    const [call] = env.calls();
    const text = JSON.stringify(call);
    assert.ok(!text.includes('must-not-reach-git'));
    assert.equal(call.env.AI_API_KEY, undefined);
    assert.equal(call.env.GITHUB_TOKEN, undefined);
  } finally {
    if (saved === undefined) delete process.env.AI_API_KEY;
    else process.env.AI_API_KEY = saved;
    delete process.env.GITHUB_TOKEN;
  }
});

test('the token is never written to disk: not in the copy, not in meta, not in any file under the fetch folder', async () => {
  const env = await setup();
  await env.fetch({ token: TOKEN });
  const scan = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) scan(p);
      else {
        const bytes = fs.readFileSync(p);
        assert.ok(!bytes.includes(TOKEN) && !bytes.includes(BASIC), `token found in ${p}`);
      }
    }
  };
  scan(env.reposDir);
  assert.equal(fs.existsSync(path.join(env.dest, 'files', '.git')), false, '.git (and its config) is gone');
});

test('the git command line itself is unchanged by a token (same hardened set)', () => {
  const a = buildCloneArgs({ url: 'https://github.com/a/b', dest: 'd', branch: null, homeDir: 'h' });
  assert.ok(a.join(' ').includes('protocol.https.allow=always'));
  assert.ok(a.join(' ').includes('http.followRedirects=false'), 'a redirect can never carry the token to another host');
  assert.ok(!a.join(' ').includes('extraHeader'));
});

test('the header is sent to github.com and to no other host (checked with the real git config rules)', () => {
  const tmp = makeTempDir('evolv-urlmatch-');
  cleanups.push(tmp.cleanup);
  const home = path.join(tmp.dir, '.git-home');
  ensureGitHome(home);
  const env = { ...buildGitEnv(home, TOKEN) };
  const ask = (url) => {
    try {
      return execFileSync('git', ['config', '--get-urlmatch', 'http.extraHeader', url], { env, encoding: 'utf8', windowsHide: true }).trim();
    } catch (err) {
      return err.status === 1 ? '' : Promise.reject(err);
    }
  };
  assert.equal(ask('https://github.com/octocat/Secret-Project'), `Authorization: Basic ${BASIC}`);
  for (const other of ['https://evil.example/octocat/x', 'https://github.com.evil.example/a/b', 'https://gist.github.com/a/b', 'https://api.github.com/x', 'http://github.com/a/b', 'https://raw.githubusercontent.com/a/b']) {
    assert.equal(ask(other), '', `no header for ${other}`);
  }
});

test('buildGitEnv adds the header only when given a token', () => {
  const plain = buildGitEnv(path.join('C:', 'home'));
  assert.equal(plain.GIT_CONFIG_COUNT, undefined);
  const withToken = buildGitEnv(path.join('C:', 'home'), TOKEN);
  assert.equal(withToken.GIT_CONFIG_COUNT, '1');
  assert.ok(!Object.keys(withToken).includes('GITHUB_TOKEN'));
});

test('a rejected token: plain words, the folder is removed, and git\'s own text (which contains the token) is never shown', async () => {
  const env = await setup('fail-auth');
  await assert.rejects(env.fetch({ token: TOKEN }), (e) => {
    assert.equal(e.code, 'fetch_failed');
    assert.match(e.message, /did not accept the token|does not have access/i);
    for (const bad of [TOKEN, BASIC, 'x-access-token', 'github_pat_', 'fatal:', 'Authorization']) assert.ok(!e.message.includes(bad), `the message contains ${bad}`);
    assert.ok(!(e.stack ?? '').includes(TOKEN), 'not in the stack either');
    return true;
  });
  assert.equal(fs.existsSync(env.dest), false);
});

test('any other failure text that happens to contain the token is not shown either', async () => {
  const env = await setup('fail-leak');
  await assert.rejects(env.fetch({ token: TOKEN }), (e) => {
    for (const bad of [TOKEN, BASIC, 'x-access-token']) assert.ok(!e.message.includes(bad), e.message);
    return true;
  });
});

test('a public-repository fetch without a token still says "public" in its failure', async () => {
  const env = await setup('fail-auth');
  await assert.rejects(env.fetch(), (e) => /public GitHub repository|doesn't exist/i.test(e.message));
});
