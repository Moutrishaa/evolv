// Local git repositories for the "Ask about a project" tests. No network: the supervisor is pointed at these
// through the test-only `repoSource` seam (a file:// address), never through .env.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { makeTempDir } from './helpers.js';

const execFileP = promisify(execFile);

/** @param {string} cwd @param {string[]} args @param {string} [input] */
async function git(cwd, args, input) {
  const p = execFileP('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd, windowsHide: true, maxBuffer: 50 * 1024 * 1024 });
  if (input !== undefined) p.child.stdin?.end(input);
  return (await p).stdout;
}

/**
 * Makes a repository with one commit on `main`. files: { 'a/b.txt': 'text' | Buffer }.
 * links: { 'name': 'target' } are committed as real symlink entries (mode 120000) without needing OS symlink rights.
 * gitlinks: { 'sub': '<40 hex>' } are committed as submodule entries (mode 160000).
 * extraBranches: { dev: { 'file': 'text' } } adds a branch with those files on top of main.
 * @param {Record<string, string|Buffer>} files
 * @param {{ links?: Record<string,string>, gitlinks?: Record<string,string>, extraBranches?: Record<string, Record<string, string>> }} [opts]
 */
export async function makeLocalRepo(files, { links = {}, gitlinks = {}, extraBranches = {} } = {}) {
  const tmp = makeTempDir('evolv-repo-');
  const dir = path.join(tmp.dir, 'origin');
  fs.mkdirSync(dir, { recursive: true });
  await git(dir, ['init', '-q', '-b', 'main']);
  const put = (/** @type {string} */ rel, /** @type {string|Buffer} */ content) => {
    const f = path.join(dir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, content);
  };
  for (const [rel, content] of Object.entries(files)) put(rel, content);
  await git(dir, ['add', '-A']);
  for (const [name, target] of Object.entries(links)) {
    const blob = (await git(dir, ['hash-object', '-w', '--stdin'], target)).trim();
    await git(dir, ['update-index', '--add', '--cacheinfo', `120000,${blob},${name}`]);
  }
  for (const [name, sha] of Object.entries(gitlinks)) await git(dir, ['update-index', '--add', '--cacheinfo', `160000,${sha},${name}`]);
  await git(dir, ['commit', '-q', '-m', 'first', '--allow-empty']);
  for (const [branch, more] of Object.entries(extraBranches)) {
    await git(dir, ['checkout', '-q', '-b', branch]);
    for (const [rel, content] of Object.entries(more)) put(rel, content);
    await git(dir, ['add', '-A']);
    await git(dir, ['commit', '-q', '-m', `on ${branch}`]);
    await git(dir, ['checkout', '-q', 'main']);
  }
  const commit = (await git(dir, ['rev-parse', 'main'])).trim();
  return { dir, commit, url: pathToFileURL(dir).href, cleanup: tmp.cleanup };
}

/** The `repoSource` seam: every GitHub link is fetched from this local repository instead, over file://. */
export const sourceFor = (/** @type {{ url: string }} */ repo) => ({ cloneUrl: () => repo.url, allowFile: true });

const FAKE_GIT = path.join(import.meta.dirname, '..', 'fakes', 'fake-git.js');

/**
 * The same seam, but git is the recording stand-in (test-fixtures/fakes/fake-git.js). mode: 'pass' runs the real git after
 * recording its arguments and environment, 'fail-auth' fails like a rejected token. Returns the source and a reader of what was recorded.
 * @param {{ url: string }} repo @param {string} recordFile @param {'pass'|'fail-auth'|'fail-leak'} [mode]
 */
export function recordingSourceFor(repo, recordFile, mode = 'pass') {
  return {
    cloneUrl: () => repo.url,
    allowFile: true,
    git: { file: process.execPath, args: [FAKE_GIT, recordFile, mode] },
  };
}

/** What the recording git was started with, one entry per call: { mode, argv, env }. @param {string} recordFile */
export function readRecorded(recordFile) {
  if (!fs.existsSync(recordFile)) return [];
  return fs.readFileSync(recordFile, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
}
