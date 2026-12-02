// Ask about a project: fetching a read-only copy. A local repository stands in for GitHub (no network).
// The copy is text only: nothing is built, run or installed, and anything over a limit is refused and deleted.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fetchRepo, buildCloneArgs, buildGitEnv, sanitizeTree, ensureGitHome } from '../../supervisor/services/repo-fetch.js';
import { parseRepoLink } from '../../supervisor/services/repo-link.js';
import { makeLocalRepo, sourceFor } from '../../test-fixtures/helpers/repos.js';
import { makeTempDir } from '../../test-fixtures/helpers/helpers.js';

const cleanups = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()();
});

const LIMITS = { maxBytes: 5 * 1024 * 1024, maxFiles: 1000, maxFileBytes: 512 * 1024 };
const LINK = parseRepoLink('https://github.com/octocat/Hello-World');

async function setup(files, repoOpts) {
  const repo = await makeLocalRepo(files, repoOpts);
  const tmp = makeTempDir('evolv-fetch-');
  cleanups.push(repo.cleanup, tmp.cleanup);
  const reposDir = path.join(tmp.dir, 'repos');
  fs.mkdirSync(reposDir);
  const homeDir = path.join(reposDir, '.git-home');
  const dest = path.join(reposDir, 'job1');
  return {
    repo, reposDir, dest, tmp,
    fetch: (over = {}) => fetchRepo({ link: LINK, destRoot: dest, homeDir, limits: LIMITS, timeoutMs: 60_000, source: sourceFor(repo), ...over }),
    files: () => path.join(dest, 'files'),
  };
}

const kb = (n) => 'x'.repeat(n * 1024);

test('a normal repository is copied as plain files, with its commit and branch recorded', async () => {
  const env = await setup({ 'README.md': '# Hello\n', 'src/app.js': 'export const a = 1;\n' });
  const r = await env.fetch();
  assert.equal(r.commit, env.repo.commit);
  assert.equal(r.branch, 'main');
  assert.equal(r.files, 2);
  assert.ok(r.bytes > 0);
  assert.equal(fs.readFileSync(path.join(env.files(), 'src', 'app.js'), 'utf8'), 'export const a = 1;\n');
});

test('.git is removed from the copy after the commit is recorded', async () => {
  const env = await setup({ 'a.txt': 'a' });
  await env.fetch();
  assert.equal(fs.existsSync(path.join(env.files(), '.git')), false);
});

test('a /tree/<branch> link fetches that branch', async () => {
  const env = await setup({ 'a.txt': 'main' }, { extraBranches: { dev: { 'only-on-dev.txt': 'dev' } } });
  const r = await env.fetch({ link: parseRepoLink('https://github.com/octocat/Hello-World/tree/dev') });
  assert.equal(r.branch, 'dev');
  assert.ok(fs.existsSync(path.join(env.files(), 'only-on-dev.txt')));
});

test('a branch that does not exist is a plain failure and the folder is removed', async () => {
  const env = await setup({ 'a.txt': 'a' });
  await assert.rejects(env.fetch({ link: parseRepoLink('https://github.com/octocat/Hello-World/tree/nope') }), (e) => e.code === 'fetch_failed' && /branch/i.test(e.message));
  assert.equal(fs.existsSync(env.dest), false);
});

test('over the total size: refused with a clear message, and the partial download is deleted', async () => {
  const env = await setup({ 'a.txt': kb(400), 'b.txt': kb(400).replace(/x/g, 'y'), 'c.txt': kb(400).replace(/x/g, 'z') });
  await assert.rejects(env.fetch({ limits: { ...LIMITS, maxBytes: 500 * 1024 } }), (e) => e.code === 'too_large' && /too large/i.test(e.message) && e.httpStatus === 422);
  assert.equal(fs.existsSync(env.dest), false, 'nothing is left behind');
});

test('too many files: refused and deleted', async () => {
  const files = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`f${i}.txt`, `file ${i}`]));
  const env = await setup(files);
  await assert.rejects(env.fetch({ limits: { ...LIMITS, maxFiles: 5 } }), (e) => e.code === 'too_large' && /files/i.test(e.message));
  assert.equal(fs.existsSync(env.dest), false);
});

test('a file over the per-file limit is left out (and counted), the rest is kept', async () => {
  const env = await setup({ 'small.txt': 'ok', 'big.min.js': kb(300), 'src/a.js': 'a' });
  const r = await env.fetch({ limits: { ...LIMITS, maxFileBytes: 100 * 1024 } });
  assert.equal(r.skipped.large, 1);
  assert.equal(fs.existsSync(path.join(env.files(), 'big.min.js')), false);
  assert.ok(fs.existsSync(path.join(env.files(), 'small.txt')));
  assert.equal(r.files, 2, 'left-out files are not counted');
});

test('binary files are left out', async () => {
  const env = await setup({ 'text.txt': 'hello', 'logo.png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 13, 1, 2, 3]) });
  const r = await env.fetch();
  assert.equal(r.skipped.binary, 1);
  assert.equal(fs.existsSync(path.join(env.files(), 'logo.png')), false);
  assert.ok(fs.existsSync(path.join(env.files(), 'text.txt')));
});

test('timeout: the fetch is stopped, reported plainly, and the folder is removed', async () => {
  const env = await setup({ 'a.txt': 'a' });
  await assert.rejects(env.fetch({ timeoutMs: 1 }), (e) => e.code === 'fetch_timeout' && /too long/i.test(e.message));
  assert.equal(fs.existsSync(env.dest), false);
});

test('cancel: an aborted signal stops the fetch and removes the folder', async () => {
  const env = await setup({ 'a.txt': 'a' });
  const ac = new AbortController();
  const p = env.fetch({ signal: ac.signal });
  ac.abort();
  await assert.rejects(p, (e) => e.code === 'cancelled');
  assert.equal(fs.existsSync(env.dest), false);
});

test('a repository that does not exist: plain message, folder removed, no raw git output', async () => {
  const env = await setup({ 'a.txt': 'a' });
  await assert.rejects(
    env.fetch({ source: { cloneUrl: () => 'file:///definitely/not/here', allowFile: true } }),
    (e) => e.code === 'fetch_failed' && /public GitHub repository|doesn't exist/i.test(e.message) && !/fatal:/i.test(e.message),
  );
  assert.equal(fs.existsSync(env.dest), false);
});

test('a symlink in the repository arrives as a plain text file, never as a link', async () => {
  const env = await setup({ 'a.txt': 'a' }, { links: { evil: '../../outside-secret' } });
  await env.fetch();
  const st = fs.lstatSync(path.join(env.files(), 'evil'));
  assert.equal(st.isSymbolicLink(), false);
  assert.equal(st.isFile(), true);
});

test('a submodule is not fetched: no second clone, no error', async () => {
  const env = await setup({ 'a.txt': 'a', '.gitmodules': '[submodule "s"]\n\tpath = sub\n\turl = https://example.invalid/never.git\n' }, { gitlinks: { sub: 'a'.repeat(40) } });
  const r = await env.fetch();
  assert.equal(r.files, 2, 'a.txt and .gitmodules; the submodule folder is empty or absent');
  assert.equal(fs.existsSync(path.join(env.files(), 'sub', 'a.txt')), false);
});

test('sanitizeTree removes links and junctions without touching what they point at', () => {
  const tmp = makeTempDir('evolv-sanitize-');
  cleanups.push(tmp.cleanup);
  const outside = path.join(tmp.dir, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'OUTSIDE');
  const tree = path.join(tmp.dir, 'tree');
  fs.mkdirSync(path.join(tree, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(tree, 'ok.txt'), 'fine');
  fs.symlinkSync(outside, path.join(tree, 'sub', 'junction'), 'junction');
  let madeFileLink = true;
  try {
    fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(tree, 'filelink.txt'), 'file');
  } catch {
    madeFileLink = false; // Windows without the symlink privilege
  }
  const r = sanitizeTree(tree, LIMITS);
  assert.equal(fs.existsSync(path.join(tree, 'sub', 'junction')), false);
  if (madeFileLink) assert.equal(fs.existsSync(path.join(tree, 'filelink.txt')), false);
  assert.equal(fs.readFileSync(path.join(outside, 'secret.txt'), 'utf8'), 'OUTSIDE', 'the target is untouched');
  assert.ok(r.skipped.links >= 1);
  assert.equal(r.files, 1);
});

test('the git command line is hardened: https only, no hooks, no submodules, no LFS, no prompts, no redirects', () => {
  const args = buildCloneArgs({ url: 'https://github.com/a/b', dest: path.join('C:', 'x', 'files'), branch: null, homeDir: path.join('C:', 'home') });
  const flat = args.join(' ');
  for (const must of ['protocol.allow=never', 'protocol.https.allow=always', 'core.symlinks=false', 'core.fsmonitor=false', 'credential.helper=', 'http.followRedirects=false', 'filter.lfs.smudge=', 'filter.lfs.process=', 'filter.lfs.required=false', 'submodule.recurse=false', 'core.protectNTFS=true', '--depth 1', '--single-branch', '--no-recurse-submodules', '--no-tags']) {
    assert.ok(flat.includes(must), `missing ${must}`);
  }
  assert.ok(!flat.includes('protocol.file.allow'), 'the file protocol is not allowed in production');
  assert.ok(args.some((a) => a.startsWith('core.hooksPath=')));
  assert.ok(args.some((a) => a.startsWith('--template=')));
  assert.equal(args[args.length - 3], '--', 'the address comes after --, so it can never be read as an option');
  assert.equal(args[args.length - 2], 'https://github.com/a/b');
  assert.equal(args[0], '-c', 'every -c comes before the sub-command');
  assert.ok(args.indexOf('clone') > args.lastIndexOf('-c'));
});

test('only a test seam may allow the file protocol', () => {
  const args = buildCloneArgs({ url: 'file:///x', dest: 'd', branch: null, homeDir: 'h', allowFile: true });
  assert.ok(args.join(' ').includes('protocol.file.allow=always'));
});

test('the git environment is minimal: no AI key, no prompts, no user or system git config', () => {
  const saved = { k: process.env.AI_API_KEY, t: process.env.SOME_TOKEN };
  process.env.AI_API_KEY = 'sk-must-not-reach-git';
  process.env.SOME_TOKEN = 'also-not';
  try {
    const env = buildGitEnv(path.join('C:', 'home'));
    assert.equal(JSON.stringify(env).includes('must-not-reach-git'), false);
    assert.equal(env.AI_API_KEY, undefined);
    assert.equal(env.SOME_TOKEN, undefined);
    assert.equal(env.GIT_TERMINAL_PROMPT, '0');
    assert.equal(env.GIT_CONFIG_NOSYSTEM, '1');
    assert.ok(env.GIT_CONFIG_GLOBAL.includes('.git-home') || env.GIT_CONFIG_GLOBAL.includes('home'));
    assert.equal(env.GIT_LFS_SKIP_SMUDGE, '1');
  } finally {
    if (saved.k === undefined) delete process.env.AI_API_KEY;
    else process.env.AI_API_KEY = saved.k;
    delete process.env.SOME_TOKEN;
  }
});

test('ensureGitHome creates an empty config, hooks and template folder, and is safe to repeat', () => {
  const tmp = makeTempDir('evolv-home-');
  cleanups.push(tmp.cleanup);
  const home = path.join(tmp.dir, '.git-home');
  ensureGitHome(home);
  ensureGitHome(home);
  assert.equal(fs.readFileSync(path.join(home, 'gitconfig'), 'utf8'), '');
  assert.deepEqual(fs.readdirSync(path.join(home, 'template')), []);
  assert.deepEqual(fs.readdirSync(path.join(home, 'hooks')), []);
});
