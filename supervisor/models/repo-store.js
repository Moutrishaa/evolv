// The one repository copy that "Ask about a project" can hold (MVP PRD section 23).
//   state/repos/<random id>/files/      the text-only copy the question tools read
//   state/repos/<random id>/meta.json   written LAST, so a folder without a valid meta.json is an unfinished fetch
// state/ is outside app/, so the sandboxed app cannot read it, and port 3000 only ever proxies to the app.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fetchRepo } from '../services/repo-fetch.js';
import { askError } from '../services/ask-error.js';
import { validateToken } from '../services/token-scrub.js';
import { GIT_HOME_NAME } from '../constants/ask.js';

const removeDir = (/** @type {string} */ dir) => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });

/**
 * @typedef {{ name: string, owner: string, repo: string, branch: string, commit: string, files: number, bytes: number,
 *   skipped: { large: number, binary: number, links: number, other: number }, fetchedAt: string, private: boolean, tokenSet: boolean }} RepoInfo
 * @typedef {Omit<RepoInfo, 'tokenSet'> & { dir: string, requestedBranch: string|null }} StoredRepo
 */

/** @param {any} m */
function validMeta(m) {
  const s = (/** @type {unknown} */ v) => typeof v === 'string' && v.length > 0 && v.length < 300;
  const n = (/** @type {unknown} */ v) => Number.isInteger(v) && /** @type {number} */ (v) >= 0;
  return !!m && typeof m === 'object' && s(m.name) && s(m.owner) && s(m.repo) && s(m.branch) && s(m.commit) && n(m.files) && n(m.bytes) && typeof m.fetchedAt === 'string' && !Number.isNaN(Date.parse(m.fetchedAt))
    && !!m.skipped && typeof m.skipped === 'object' && (m.requestedBranch === null || s(m.requestedBranch)) && (m.private === undefined || typeof m.private === 'boolean');
}

export class RepoStore {
  /**
   * @param {{ reposDir: string, limits: { maxBytes: number, maxFiles: number, maxFileBytes: number }, fetchTimeoutMs: number,
   *   source?: { cloneUrl: (link: any) => string, allowFile: boolean, git?: { file: string, args: string[] } },
   *   tokens?: import('./repo-token-store.js').RepoTokenStore }} o
   *   source: a code-level test seam (a local repository instead of GitHub). It is never read from .env.
   *   tokens: where the token of a private repository is kept (Phase 2). Without it only public repositories can be connected.
   */
  constructor({ reposDir, limits, fetchTimeoutMs, source, tokens }) {
    this.reposDir = reposDir;
    this.limits = limits;
    this.fetchTimeoutMs = fetchTimeoutMs;
    this.source = source;
    this.tokens = tokens ?? null;
    /** @type {StoredRepo|null} */
    this.meta = null;
    fs.mkdirSync(reposDir, { recursive: true });
    this.#sweep();
  }

  /** Start-up: nothing can be fetching yet, so a folder without a valid meta.json is a leftover from a crash. Only the newest copy is kept. */
  #sweep() {
    /** @type {StoredRepo[]} */
    const good = [];
    for (const name of fs.readdirSync(this.reposDir)) {
      if (name.startsWith('.')) continue; // the git home folder
      const dir = path.join(this.reposDir, name);
      try {
        const meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
        if (validMeta(meta) && fs.statSync(path.join(dir, 'files')).isDirectory()) {
          good.push({ ...meta, dir: name });
          continue;
        }
      } catch {
        /* unfinished or damaged: removed below */
      }
      removeDir(dir);
    }
    good.sort((a, b) => Date.parse(b.fetchedAt) - Date.parse(a.fetchedAt));
    this.meta = good[0] ?? null;
    for (const extra of good.slice(1)) removeDir(path.join(this.reposDir, extra.dir));
    // A token is only ever kept for the repository that is connected: one left behind by a crash is deleted.
    const held = this.tokens?.info();
    if (held && (!this.meta || held.owner.toLowerCase() !== this.meta.owner.toLowerCase() || held.repo.toLowerCase() !== this.meta.repo.toLowerCase())) this.tokens?.remove();
  }

  /** What the console may see: no folder name, no path. @returns {RepoInfo|null} */
  current() {
    if (!this.meta) return null;
    const { dir: _dir, requestedBranch: _rb, ...info } = this.meta;
    const priv = info.private === true;
    return { ...info, private: priv, tokenSet: priv && Boolean(this.tokens?.get(this.meta.owner, this.meta.repo)) };
  }

  /** @returns {string|null} absolute path of the copy */
  filesDir() {
    return this.meta ? path.join(this.reposDir, this.meta.dir, 'files') : null;
  }

  /** @param {{ owner: string, repo: string, branch: string|null, url: string, name: string }} link @param {{ signal?: AbortSignal, onPhase?: (p: 'fetching'|'checking') => void, token?: string }} [o] */
  async #fetch(link, { signal, onPhase, token } = {}) {
    const id = crypto.randomBytes(16).toString('base64url');
    const destRoot = path.join(this.reposDir, id);
    const got = await fetchRepo({ link, destRoot, homeDir: path.join(this.reposDir, GIT_HOME_NAME), limits: this.limits, timeoutMs: this.fetchTimeoutMs, signal, onPhase, token, source: this.source });
    /** @type {StoredRepo} */
    const meta = { dir: id, name: link.name, owner: link.owner, repo: link.repo, requestedBranch: link.branch, branch: got.branch, commit: got.commit, files: got.files, bytes: got.bytes, skipped: got.skipped, fetchedAt: new Date().toISOString(), private: Boolean(token) };
    try {
      const tmp = path.join(destRoot, 'meta.json.tmp');
      fs.writeFileSync(tmp, JSON.stringify(meta));
      fs.renameSync(tmp, path.join(destRoot, 'meta.json'));
    } catch {
      removeDir(destRoot);
      throw askError('fetch_failed', 'Evolv could not save the repository copy.');
    }
    return meta;
  }

  /**
   * Saves the token for the new copy, after the fetch worked. If it cannot be saved safely the copy is removed too, so a private
   * repository is never left connected without its token being held properly.
   * @param {StoredRepo} meta @param {string|undefined} token
   */
  #keepToken(meta, token) {
    if (!token) return;
    try {
      if (!this.tokens) throw new Error('no token store');
      this.tokens.set(meta.owner, meta.repo, token);
    } catch (err) {
      removeDir(path.join(this.reposDir, meta.dir));
      throw err instanceof Error && /** @type {any} */ (err).expose === true ? err : askError('fetch_failed', 'The token could not be saved safely, so nothing was kept.');
    }
  }

  /** @param {{ owner: string, repo: string, branch: string|null, url: string, name: string }} link @param {{ signal?: AbortSignal, onPhase?: (p: 'fetching'|'checking') => void, token?: string }} [o] */
  async connect(link, o) {
    if (this.meta) throw askError('conflict', 'A repository is already connected. Remove it first, or use Refresh.');
    if (o?.token) validateToken(o.token);
    const meta = await this.#fetch(link, o);
    this.#keepToken(meta, o?.token);
    this.meta = meta;
    return /** @type {RepoInfo} */ (this.current());
  }

  /**
   * Fetches the same repository again into a NEW folder. Only when that works is the old copy replaced; a failure keeps it.
   * A private repository uses its saved token, or the new one given here (which is saved only after the fetch worked).
   * @param {{ signal?: AbortSignal, onPhase?: (p: 'fetching'|'checking') => void, token?: string }} [o]
   */
  async refresh(o) {
    const old = this.meta;
    if (!old) throw askError('no_repository', 'No repository is connected.');
    if (o?.token) validateToken(o.token);
    const token = o?.token ?? (old.private ? this.tokens?.get(old.owner, old.repo) ?? undefined : undefined);
    if (old.private && !token) throw askError('token_missing', 'This is a private repository and its token was removed. Paste a new token to refresh.');
    const link = { owner: old.owner, repo: old.repo, branch: old.requestedBranch, url: `https://github.com/${old.owner}/${old.repo}`, name: old.name };
    const meta = await this.#fetch(link, { signal: o?.signal, onPhase: o?.onPhase, token });
    this.#keepToken(meta, o?.token); // a saved token is already held; only a newly given one is written
    this.meta = meta;
    removeDir(path.join(this.reposDir, old.dir));
    return /** @type {RepoInfo} */ (this.current());
  }

  /** Removes the copy, and the token with it. */
  remove() {
    const old = this.meta;
    if (!old) throw askError('no_repository', 'No repository is connected.');
    this.meta = null;
    removeDir(path.join(this.reposDir, old.dir));
    this.tokens?.remove();
  }

  /** Deletes only the token. The copy stays, but cannot be refreshed until a new token is given. */
  removeToken() {
    if (!this.tokens || (!this.tokens.info() && !this.tokens.problem)) throw askError('not_found', 'No token is saved.');
    this.tokens.remove();
  }
}
