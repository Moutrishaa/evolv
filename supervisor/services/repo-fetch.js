// "Ask about a project": fetching a read-only copy of a public GitHub repository.
//
// The copy is TEXT ONLY. Nothing from it is ever run, built or installed. Git is the only program started, through
// execFile (never a shell), with a minimal environment (no AI key), https only, and everything that could run code or
// reach elsewhere turned off: no hooks, no submodules, no LFS download, no filters, no credential prompts, no
// redirects, no other protocol. Symlinks are never created, and any that appear anyway are removed.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import { askError } from './ask-error.js';
import { scrubSecrets } from './token-scrub.js';
import { REPO_MAX_DEPTH } from '../constants/ask.js';

const execFileP = promisify(execFile);

/** Where a link is fetched from. Production fetches the https address itself; tests are given a local one (never from .env). */
const DEFAULT_SOURCE = { cloneUrl: (/** @type {{ url: string }} */ link) => link.url, allowFile: false };

/** @param {string} dir */
const removeDir = (dir) => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });

/** An empty git config, hooks folder and template folder, so nothing from the user's own git setup applies. @param {string} homeDir */
export function ensureGitHome(homeDir) {
  fs.mkdirSync(path.join(homeDir, 'template'), { recursive: true });
  fs.mkdirSync(path.join(homeDir, 'hooks'), { recursive: true });
  const cfg = path.join(homeDir, 'gitconfig');
  if (!fs.existsSync(cfg)) fs.writeFileSync(cfg, '');
}

/** Variables git needs to run at all (and a proxy, if the user's network needs one). Nothing else is passed on: never the AI key. */
const PASS_THROUGH = ['PATH', 'Path', 'SYSTEMROOT', 'SystemRoot', 'WINDIR', 'windir', 'COMSPEC', 'ComSpec', 'PATHEXT', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LC_ALL',
  'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'NO_PROXY', 'no_proxy', 'ALL_PROXY', 'all_proxy'];

/**
 * @param {string} homeDir
 * @param {string} [token]  a fine-grained GitHub token for a private repository. It goes into git's ENVIRONMENT only (git reads
 *   GIT_CONFIG_COUNT/KEY/VALUE as configuration), never onto the command line, into a URL or onto disk. The setting is scoped to
 *   https://github.com/, so git sends it to no other address, and redirects are off.
 * @returns {Record<string, string>}
 */
export function buildGitEnv(homeDir, token) {
  /** @type {Record<string, string>} */
  const env = {};
  for (const k of PASS_THROUGH) if (process.env[k] !== undefined) env[k] = /** @type {string} */ (process.env[k]);
  return {
    ...env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    GIT_CONFIG_GLOBAL: path.join(homeDir, 'gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0', // never wait for a user name or password
    GCM_INTERACTIVE: 'never',
    GIT_LFS_SKIP_SMUDGE: '1',
    GIT_OPTIONAL_LOCKS: '0',
    ...(token
      ? {
          GIT_CONFIG_COUNT: '1',
          GIT_CONFIG_KEY_0: 'http.https://github.com/.extraHeader',
          GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`,
        }
      : {}),
  };
}

/**
 * @param {{ url: string, dest: string, branch: string|null, homeDir: string, allowFile?: boolean }} o
 * @returns {string[]}
 */
export function buildCloneArgs({ url, dest, branch, homeDir, allowFile = false }) {
  /** @type {Record<string, string>} */
  const config = {
    'protocol.allow': 'never',
    'protocol.https.allow': 'always',
    ...(allowFile ? { 'protocol.file.allow': 'always' } : {}), // a test seam only; production never allows it
    'core.symlinks': 'false', // a symlink in the repository becomes a small text file
    'core.fsmonitor': 'false',
    'core.hooksPath': path.join(homeDir, 'hooks'),
    'core.protectNTFS': 'true',
    'core.autocrlf': 'false',
    'transfer.fsckObjects': 'true', // malformed or booby-trapped objects are refused, not stored
    'credential.helper': '',
    'http.followRedirects': 'false',
    'filter.lfs.smudge': '',
    'filter.lfs.process': '',
    'filter.lfs.required': 'false',
    'submodule.recurse': 'false',
    'advice.detachedHead': 'false',
  };
  /** @type {string[]} */
  const args = [];
  for (const [k, v] of Object.entries(config)) args.push('-c', `${k}=${v}`);
  args.push('clone', '--depth', '1', '--single-branch', '--no-tags', '--no-recurse-submodules', '--quiet', `--template=${path.join(homeDir, 'template')}`);
  if (branch) args.push('--branch', branch);
  args.push('--', url, dest);
  return args;
}

/** Total bytes under a folder, counting links as links (never followed). Stops early once past `cap`. @param {string} dir @param {number} cap */
export function dirSize(dir, cap = Infinity) {
  let total = 0;
  const stack = [dir];
  while (stack.length) {
    const d = /** @type {string} */ (stack.pop());
    let entries;
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const p = path.join(d, e.name);
      try {
        const st = fs.lstatSync(p);
        if (st.isDirectory()) stack.push(p);
        else total += st.size;
      } catch {
        /* a file that vanished while git was writing */
      }
      if (total > cap) return total;
    }
  }
  return total;
}

/** @param {string} p */
function removeLink(p) {
  try {
    fs.rmSync(p, { force: true, recursive: false }); // removes the link itself, never what it points at
  } catch {
    fs.rmdirSync(p); // a directory link on Windows
  }
}

/**
 * Makes the fetched folder safe and measures it: removes links and junctions, special files, anything nested too deeply,
 * files over the per-file limit and binary files. Throws too_large when the rest is over the total or file-count limit.
 * @param {string} root @param {{ maxBytes: number, maxFiles: number, maxFileBytes: number }} limits
 */
export function sanitizeTree(root, limits) {
  const skipped = { large: 0, binary: 0, links: 0, other: 0 };
  let files = 0;
  let bytes = 0;
  const tooLarge = (/** @type {string} */ why) => askError('too_large', `This repository is too large: ${why} Nothing was kept.`);
  const head = Buffer.alloc(8000);
  /** @param {string} dir @param {number} depth */
  const walk = (dir, depth) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      const st = fs.lstatSync(p);
      if (st.isSymbolicLink()) {
        removeLink(p);
        skipped.links++;
      } else if (st.isDirectory()) {
        if (depth >= REPO_MAX_DEPTH) {
          removeDir(p);
          skipped.other++;
        } else walk(p, depth + 1);
      } else if (st.isFile()) {
        if (st.size > limits.maxFileBytes) {
          fs.unlinkSync(p);
          skipped.large++;
          continue;
        }
        const fd = fs.openSync(p, 'r');
        let n = 0;
        try {
          n = fs.readSync(fd, head, 0, head.length, 0);
        } finally {
          fs.closeSync(fd);
        }
        if (head.subarray(0, n).includes(0)) {
          fs.unlinkSync(p);
          skipped.binary++;
          continue;
        }
        files++;
        bytes += st.size;
        if (files > limits.maxFiles) throw tooLarge(`it has more than ${limits.maxFiles} files.`);
        if (bytes > limits.maxBytes) throw tooLarge(`Evolv reads up to ${Math.max(1, Math.round(limits.maxBytes / (1024 * 1024)))} MB of text.`);
      } else {
        fs.unlinkSync(p);
        skipped.other++;
      }
    }
  };
  walk(root, 1);
  return { files, bytes, skipped };
}

/** Stops git and everything it started (git starts helper programs, which a plain kill would leave running). @param {import('node:child_process').ChildProcess} child */
async function killTree(child) {
  if (!child.pid) return;
  if (process.platform === 'win32') await execFileP('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }).catch(() => {});
  else child.kill('SIGKILL');
}

/** What went wrong, in plain words, from git's own text (which is never shown). @param {string} stderr @param {boolean} [authed] a token was used */
function explain(stderr, authed = false) {
  if (/remote branch .* not found|could not find remote branch/i.test(stderr)) return askError('fetch_failed', "That branch doesn't exist in this repository. Check the link, or leave the branch out.");
  if (authed && /authentication failed|invalid username|could not read username|not found|does not exist|denied|403|404|401/i.test(stderr) && !/could not resolve host|failed to connect/i.test(stderr)) {
    return askError('fetch_failed', 'GitHub did not accept the token, or it does not have access to this repository. Check that the token is for this repository and that Contents is set to Read-only.');
  }
  if (/could not resolve host|failed to connect|could not connect|network is unreachable|connection (reset|refused|timed out)|timed out/i.test(stderr)) {
    return askError('fetch_failed', 'Evolv could not reach GitHub. Check your internet connection and try again.');
  }
  if (/not found|does not exist|could not read username|authentication failed|invalid username|does not appear to be a git repository|unable to access|403|404|401/i.test(stderr)) {
    return askError('fetch_failed', "That link isn't a public GitHub repository, or it doesn't exist.");
  }
  return askError('fetch_failed', 'Evolv could not fetch that repository. Check the link and try again.');
}

/**
 * @param {{ link: { url: string, branch: string|null }, destRoot: string, homeDir: string,
 *   limits: { maxBytes: number, maxFiles: number, maxFileBytes: number }, timeoutMs: number, signal?: AbortSignal,
 *   onPhase?: (phase: 'fetching'|'checking') => void, token?: string,
 *   source?: { cloneUrl: (link: any) => string, allowFile: boolean, git?: { file: string, args: string[] } } }} o
 *   token: for a private repository. source.git is a test seam (a recording stand-in for git), never set in production.
 *   destRoot: a new folder for this fetch. The copy ends up in <destRoot>/files. On ANY failure destRoot is deleted, partial download included.
 * @returns {Promise<{ commit: string, branch: string, files: number, bytes: number, skipped: { large: number, binary: number, links: number, other: number } }>}
 */
export async function fetchRepo({ link, destRoot, homeDir, limits, timeoutMs, signal, onPhase = () => {}, token, source = DEFAULT_SOURCE }) {
  const filesDir = path.join(destRoot, 'files');
  try {
    if (signal?.aborted) throw askError('cancelled', 'Fetching was cancelled. Nothing was kept.');
    ensureGitHome(homeDir);
    fs.mkdirSync(destRoot, { recursive: true });
    onPhase('fetching');
    const env = buildGitEnv(homeDir); // no token: every later git call runs without credentials
    const args = buildCloneArgs({ url: source.cloneUrl(link), dest: filesDir, branch: link.branch, homeDir, allowFile: source.allowFile });
    await runClone({ args, env: buildGitEnv(homeDir, token), cwd: destRoot, destRoot, limits, timeoutMs, signal, authed: Boolean(token), git: source.git });

    onPhase('checking');
    if (signal?.aborted) throw askError('cancelled', 'Fetching was cancelled. Nothing was kept.');
    const safe = ['-c', 'core.fsmonitor=false', '-C', filesDir];
    const git = async (/** @type {string[]} */ a) => (await execFileP('git', [...safe, ...a], { env, windowsHide: true, timeout: 20_000, cwd: destRoot })).stdout.trim();
    const commit = await git(['rev-parse', 'HEAD']);
    const branch = (await git(['rev-parse', '--abbrev-ref', 'HEAD'])) || link.branch || 'HEAD';
    if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(commit)) throw askError('fetch_failed', 'Evolv could not read that repository.');
    removeDir(path.join(filesDir, '.git')); // the history is not needed again; the path guard hides any .git name regardless
    const { files, bytes, skipped } = sanitizeTree(filesDir, limits);
    return { commit, branch, files, bytes, skipped };
  } catch (err) {
    removeDir(destRoot);
    if (err && /** @type {any} */ (err).expose === true) {
      /** @type {any} */ (err).message = scrubSecrets(/** @type {any} */ (err).message, [token]);
      throw err;
    }
    throw askError('fetch_failed', 'Evolv could not fetch that repository. Check the link and try again.');
  }
}

/** Runs `git clone` with a time limit, a size watchdog and cancel. Resolves when it succeeded; rejects with a plain error. */
function runClone({ args, env, cwd, destRoot, limits, timeoutMs, signal, authed = false, git }) {
  return new Promise((resolve, reject) => {
    /** @type {null|'timeout'|'cancelled'|'too_large'} */
    let reason = null;
    let finished = false;
    const child = execFile(git?.file ?? 'git', [...(git?.args ?? []), ...args], { env, cwd, windowsHide: true, maxBuffer: 1024 * 1024 }, (err, _out, stderr) => {
      finished = true;
      clearTimeout(timer);
      clearInterval(watch);
      signal?.removeEventListener('abort', onAbort);
      if (reason === 'timeout') return reject(askError('fetch_timeout', `Fetching took too long (the limit is ${Math.round(timeoutMs / 1000)} seconds). Nothing was kept.`));
      if (reason === 'cancelled') return reject(askError('cancelled', 'Fetching was cancelled. Nothing was kept.'));
      if (reason === 'too_large') return reject(askError('too_large', `This repository is too large: Evolv reads up to ${Math.max(1, Math.round(limits.maxBytes / (1024 * 1024)))} MB of text. Nothing was kept.`));
      if (err) return reject(explain(String(stderr ?? ''), authed));
      resolve(undefined);
    });
    /** @param {'timeout'|'cancelled'|'too_large'} why */
    const stop = (why) => {
      if (finished || reason) return;
      reason = why;
      void killTree(child);
    };
    const timer = setTimeout(() => stop('timeout'), timeoutMs);
    // The download cannot be measured in advance, so the folder is watched while git works. It holds the download and
    // the checked-out files, so twice the limit is the point where it is certainly too large. The exact check follows.
    const watch = setInterval(() => {
      if (dirSize(destRoot, limits.maxBytes * 2) > limits.maxBytes * 2) stop('too_large');
    }, 400);
    const onAbort = () => stop('cancelled');
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
  });
}
