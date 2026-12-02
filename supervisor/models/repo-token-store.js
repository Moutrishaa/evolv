// "Ask about a project", Phase 2: where the GitHub token lives. Supervisor side only: state/repo-token.json, outside app/
// (so the sandbox cannot read it) and git-ignored. ONE token, bound to the ONE repository it was given for, so it can never be
// used for another. It is plain text, like the AI keys in state/ai-profiles.json, but the file is locked to this user:
// the temp file is restricted BEFORE the token is written into it, so it is never briefly readable by others.
// The token is held in a private field: it does not show up when the store is printed, logged or serialised, and no
// method returns it except get(), which only the fetch code calls.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { validateToken } from '../services/token-scrub.js';
import { ApiError } from '../middleware/http.js';

const VERSION = 1;

/** Only this user may read or change the file. icacls on Windows (mode bits mean nothing there), 0600 elsewhere. @param {string} file */
export function restrictFile(file) {
  if (process.platform === 'win32') {
    execFileSync('icacls', [file, '/inheritance:r', '/grant:r', `${os.userInfo().username}:F`], { windowsHide: true, stdio: 'ignore' });
  } else {
    fs.chmodSync(file, 0o600);
  }
}

const same = (/** @type {string} */ a, /** @type {string} */ b) => a.toLowerCase() === b.toLowerCase(); // GitHub names are case-insensitive

export class RepoTokenStore {
  #token = /** @type {string|null} */ (null);
  #owner = '';
  #repo = '';

  /** @param {{ file: string, restrict?: (file: string) => void }} o  restrict: a test seam for "the file cannot be locked down" */
  constructor({ file, restrict = restrictFile }) {
    this.file = file;
    this.restrict = restrict;
    /** Set when the file exists but cannot be trusted. The token is then treated as absent. @type {string|null} */
    this.problem = null;
    this.#load();
  }

  #load() {
    if (!fs.existsSync(this.file)) return;
    try {
      const d = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (!d || d.version !== VERSION || typeof d.owner !== 'string' || typeof d.repo !== 'string' || !d.owner || !d.repo) throw new Error('shape');
      validateToken(d.token);
      this.#token = d.token;
      this.#owner = d.owner;
      this.#repo = d.repo;
    } catch {
      this.problem = `The saved token file is damaged, so no token is used. Remove the token in the console to delete the file (${path.basename(this.file)}).`;
    }
  }

  /** The token, only for the repository it was saved for. @param {string} owner @param {string} repo @returns {string|null} */
  get(owner, repo) {
    return this.#token !== null && same(owner, this.#owner) && same(repo, this.#repo) ? this.#token : null;
  }

  /** Which repository holds a token. Never the token itself. @returns {{ owner: string, repo: string }|null} */
  info() {
    return this.#token === null ? null : { owner: this.#owner, repo: this.#repo };
  }

  /** @param {string} owner @param {string} repo @param {unknown} token */
  set(owner, repo, token) {
    const value = validateToken(token);
    const dir = path.dirname(this.file);
    const tmp = `${this.file}.tmp`;
    fs.mkdirSync(dir, { recursive: true });
    try {
      fs.writeFileSync(tmp, ''); // an empty file first, so it can be locked down before the token goes in
      this.restrict(tmp);
      fs.writeFileSync(tmp, JSON.stringify({ version: VERSION, owner, repo, token: value }));
      for (let attempt = 0; ; attempt++) {
        try {
          fs.renameSync(tmp, this.file);
          break;
        } catch (err) {
          if (attempt >= 8 || !['EPERM', 'EBUSY', 'EACCES'].includes(/** @type {any} */ (err).code)) throw err;
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15 * (attempt + 1)); // Windows can briefly hold a file open
        }
      }
    } catch (err) {
      if (err instanceof ApiError) throw err;
      throw new ApiError(500, 'internal_error', 'The token could not be saved safely, so it was not saved.');
    } finally {
      fs.rmSync(tmp, { force: true });
    }
    this.#token = value;
    this.#owner = owner;
    this.#repo = repo;
    this.problem = null;
  }

  /** Deletes the token and its file for real. @returns {boolean} true if there was something to delete */
  remove() {
    const had = this.#token !== null || fs.existsSync(this.file) || fs.existsSync(`${this.file}.tmp`);
    fs.rmSync(this.file, { force: true });
    fs.rmSync(`${this.file}.tmp`, { force: true });
    this.#token = null;
    this.#owner = '';
    this.#repo = '';
    this.problem = null;
    return had;
  }
}
