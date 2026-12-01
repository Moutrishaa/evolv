// The version store: seed the app, and list its versions. A version is a git commit in app/.
// Promoting a change is in services/promote.js. Git runs only through execFile, never a shell.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import { META_PREFIX } from '../constants/storage.js';

const execFileP = promisify(execFile);

/**
 * @param {string} cwd
 * @param {string[]} args
 */
export async function git(cwd, args) {
  const { stdout } = await execFileP('git', args, { cwd, windowsHide: true, maxBuffer: 10 * 1024 * 1024 });
  return stdout;
}

/**
 * Creates app/ from the seed the first time only.
 * @param {{ seedDir: string, appDir: string }} o
 * @returns {Promise<{ seeded: boolean }>}
 */
export async function ensureSeeded({ seedDir, appDir }) {
  if (fs.existsSync(path.join(appDir, '.git'))) {
    fs.mkdirSync(path.join(appDir, 'data'), { recursive: true });
    return { seeded: false };
  }
  fs.mkdirSync(appDir, { recursive: true });
  fs.cpSync(seedDir, appDir, { recursive: true });
  fs.mkdirSync(path.join(appDir, 'data'), { recursive: true });
  // data/ is the app's only writable place and is never versioned.
  fs.writeFileSync(path.join(appDir, '.gitignore'), 'data/\n');

  await git(appDir, ['init', '--quiet']);
  // Local identity and settings so this works on a machine with no global git config.
  await git(appDir, ['config', 'user.name', 'Evolv']);
  await git(appDir, ['config', 'user.email', 'evolv@localhost']);
  await git(appDir, ['config', 'commit.gpgsign', 'false']);
  await git(appDir, ['config', 'core.autocrlf', 'false']);
  await git(appDir, ['add', '-A']);
  await git(appDir, ['commit', '--quiet', '-m', 'Initial seed app']);
  return { seeded: true };
}

/** One line, whatever the input. @param {unknown} s */
const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

/** The kinds of version that copy an earlier one. A normal change has no kind. */
const COPY_KINDS = new Set(['undo', 'redo', 'restore']);
const MAX_REDO = 1000;
const isVersionId = (/** @type {unknown} */ n) => Number.isInteger(n) && /** @type {number} */ (n) >= 1;

/**
 * @typedef {{ request: string, summary: string, files: { path: string, status: string }[], tokens: number,
 *   kind?: 'undo'|'redo'|'restore', source?: number, redo?: number[] }} VersionMeta
 *   kind/source/redo exist only on a version that copies an earlier one: `source` is the real
 *   version whose content it has, `redo` the versions an undo can still bring back, nearest first.
 */

/**
 * @param {VersionMeta} meta
 * The summary is forced onto one line so it can never forge a second metadata line; the request
 * lives inside JSON, where its newlines are escaped.
 */
export function buildCommitMessage(meta) {
  const summary = oneLine(meta.summary);
  const copy = meta.kind && COPY_KINDS.has(meta.kind) && isVersionId(meta.source) ? { kind: meta.kind, source: meta.source, ...(meta.redo?.length ? { redo: meta.redo.slice(0, MAX_REDO) } : {}) } : {};
  const payload = JSON.stringify({ request: String(meta.request ?? ''), summary, files: meta.files ?? [], tokens: meta.tokens ?? 0, ...copy });
  return `${summary.slice(0, 200) || 'Change'}\n\n${META_PREFIX}${payload}\n`;
}

/** @param {string} body @returns {VersionMeta|null} */
function parseMeta(body) {
  // The real line is appended last, so the last one wins.
  const line = body.split('\n').filter((l) => l.startsWith(META_PREFIX)).pop();
  if (!line) return null;
  try {
    const m = JSON.parse(line.slice(META_PREFIX.length));
    const okFiles = Array.isArray(m.files) && m.files.every((f) => f && typeof f.path === 'string' && typeof f.status === 'string');
    if (typeof m.request !== 'string' || typeof m.summary !== 'string' || !okFiles || !Number.isInteger(m.tokens)) return null;
    /** @type {VersionMeta} */
    const meta = { request: m.request, summary: m.summary, files: m.files, tokens: m.tokens };
    // Only well-formed copy information is believed. A kind with no valid source is dropped entirely.
    if (COPY_KINDS.has(m.kind) && isVersionId(m.source)) {
      meta.kind = m.kind;
      meta.source = m.source;
      if (Array.isArray(m.redo) && m.redo.length <= MAX_REDO && m.redo.every(isVersionId)) meta.redo = m.redo;
    }
    return meta;
  } catch {
    return null;
  }
}

/**
 * @typedef {{ id: number, hash: string, time: string, summary: string, request?: string, files?: { path: string, status: string }[],
 *   tokens?: number, kind?: 'undo'|'redo'|'restore', source?: number, redo?: number[] }} Version
 */

/**
 * Versions, newest first. Version ids are 1-based in commit order.
 * @param {string} appDir
 * @returns {Promise<Version[]>}
 */
export async function listVersions(appDir) {
  if (!fs.existsSync(path.join(appDir, '.git'))) return [];
  const out = await git(appDir, ['log', '--format=%H%x1f%cI%x1f%B%x1e']);
  const rows = out.split('\x1e').map((r) => r.replace(/^\n/, '')).filter((r) => r.trim() !== '');
  return rows.map((row, i) => {
    const [hash, time, body = ''] = row.split('\x1f');
    const meta = parseMeta(body);
    const version = { id: rows.length - i, hash, time, summary: meta ? meta.summary : oneLine(body.split('\n')[0]) };
    if (!meta) return version;
    return { ...version, request: meta.request, files: meta.files, tokens: meta.tokens, ...(meta.kind ? { kind: meta.kind, source: meta.source, ...(meta.redo ? { redo: meta.redo } : {}) } : {}) };
  });
}

// ---------- undo, redo, restore, diff ----------

/** A refusal with a plain-words message the console may show as it is. */
export class VersionError extends Error {
  /** @param {string} code @param {string} message @param {number} [httpStatus] */
  constructor(code, message, httpStatus = 409) {
    super(message);
    this.name = 'VersionError';
    this.code = code;
    this.httpStatus = httpStatus;
    this.expose = true;
  }
}

const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const DIFF_CAP = 200 * 1024;

/** The real version whose content a version has: itself, or the one it copies. @param {Version} v */
export const contentOf = (v) => v.source ?? v.id;

/** The change an undo would remove (a version id), or null on the first version. @param {Version[]} versions */
export function undoableVersion(versions) {
  const latest = versions[0];
  if (!latest) return null;
  const m = contentOf(latest);
  return m > 1 ? m : null;
}

/** The change a redo would bring back (a version id), or null. Only right after an undo (or redo). @param {Version[]} versions */
export function redoableVersion(versions) {
  const latest = versions[0];
  return latest && (latest.kind === 'undo' || latest.kind === 'redo') && latest.redo?.length ? latest.redo[0] : null;
}

/** @param {Version[]} versions @param {number} id */
const byId = (versions, id) => versions.find((v) => v.id === id);
const short = (/** @type {string} */ s) => oneLine(s).slice(0, 120);

/**
 * Decides what an operation would do, without touching anything.
 *   undo     removes the last change: the content from before the change that made the current content
 *   redo     brings back the change the last undo removed
 *   restore  the content of any earlier version
 * @param {Version[]} versions newest first @param {string} op @param {unknown} [id]
 * @returns {{ kind: 'undo'|'redo'|'restore', target: Version, meta: VersionMeta }}
 */
function pickTarget(versions, op, id) {
  const latest = versions[0];
  if (!latest) throw new VersionError('not_found', 'There are no versions yet.', 404);
  const carried = latest.kind === 'undo' || latest.kind === 'redo' ? (latest.redo ?? []) : [];

  if (op === 'undo') {
    const m = undoableVersion(versions);
    const before = m ? byId(versions, m - 1) : null;
    if (!m || !before) throw new VersionError('no_undo', 'There is nothing to undo: your app is already on its first version.');
    const target = /** @type {Version} */ (byId(versions, contentOf(before)));
    return {
      kind: 'undo',
      target,
      meta: { request: `Undo version ${m}`, summary: `Undid version ${m}: ${short(byId(versions, m)?.summary ?? '')}`, files: [], tokens: 0, kind: 'undo', source: target.id, redo: [m, ...carried].slice(0, MAX_REDO) },
    };
  }
  if (op === 'redo') {
    const r = redoableVersion(versions);
    const target = r ? byId(versions, r) : null;
    if (!r || !target) throw new VersionError('no_redo', 'There is nothing to redo. Redo is only available right after an undo.');
    return {
      kind: 'redo',
      target,
      meta: { request: `Redo version ${r}`, summary: `Redid version ${r}: ${short(target.summary)}`, files: [], tokens: 0, kind: 'redo', source: contentOf(target), redo: carried.slice(1) },
    };
  }
  if (op === 'restore') {
    const target = isVersionId(id) ? byId(versions, /** @type {number} */ (id)) : undefined;
    if (!target) throw new VersionError('not_found', 'There is no such version.', 404);
    return { kind: 'restore', target, meta: { request: `Restore version ${target.id}`, summary: `Restored version ${target.id}: ${short(target.summary)}`, files: [], tokens: 0, kind: 'restore', source: contentOf(target) } };
  }
  throw new VersionError('invalid_request', 'That is not something Evolv can do to a version.', 400);
}

/** @param {string} appDir @param {string} from @param {string} to @returns {Promise<{ path: string, status: 'added'|'modified'|'deleted' }[]>} */
async function changedBetween(appDir, from, to) {
  const out = await git(appDir, ['diff', '--name-status', '-z', '--no-renames', '--no-ext-diff', from, to, '--']);
  const parts = out.split('\0').filter((p) => p !== '');
  /** @type {{ path: string, status: 'added'|'modified'|'deleted' }[]} */
  const files = [];
  for (let i = 0; i + 1 < parts.length; i += 2) files.push({ path: parts[i + 1], status: parts[i] === 'A' ? 'added' : parts[i] === 'D' ? 'deleted' : 'modified' });
  return files;
}

/**
 * Plans an undo, redo or restore against the live version. Touches nothing.
 * Throws VersionError (409 or 404, in plain words) when it cannot be done.
 * @param {string} appDir @param {'undo'|'redo'|'restore'|string} op @param {unknown} [id] the version, for restore
 */
export async function planOperation(appDir, op, id) {
  const plan = pickTarget(await listVersions(appDir), op, id);
  const current = (await git(appDir, ['rev-parse', 'HEAD^{tree}'])).trim();
  const wanted = (await git(appDir, ['rev-parse', `${plan.target.hash}^{tree}`])).trim();
  if (current === wanted) throw new VersionError('already_current', 'Your app already looks exactly like that, so there is nothing to change.');
  return { ...plan, target: { id: plan.target.id, hash: plan.target.hash }, meta: { ...plan.meta, files: await changedBetween(appDir, 'HEAD', plan.target.hash) } };
}

/**
 * Saves the planned content as a new version on top of the live one and returns its hash.
 * Only a commit object is made: the branch, the live files and data/ are not touched. The caller
 * verifies it, then promote.js fast-forwards onto it.
 * @param {string} appDir @param {{ target: { hash: string }, meta: VersionMeta }} plan
 */
export async function createVersionCommit(appDir, plan) {
  const tree = (await git(appDir, ['rev-parse', `${plan.target.hash}^{tree}`])).trim();
  const hash = await git(appDir, ['commit-tree', tree, '-p', 'HEAD', '-m', buildCommitMessage(plan.meta)]);
  return hash.trim();
}

/**
 * What one version changed compared with the one before it (version 1: everything, as added).
 * @param {string} appDir @param {unknown} id
 * @returns {Promise<{ id: number, diff: string, files: { path: string, status: 'added'|'modified'|'deleted' }[], truncated: boolean }>}
 */
export async function diffVersion(appDir, id) {
  const versions = await listVersions(appDir);
  const v = isVersionId(id) ? byId(versions, /** @type {number} */ (id)) : undefined;
  if (!v) throw new VersionError('not_found', 'There is no such version.', 404);
  const base = byId(versions, v.id - 1)?.hash ?? EMPTY_TREE;
  const raw = await git(appDir, ['diff', '--no-color', '--no-ext-diff', '--no-renames', base, v.hash, '--']);
  const truncated = raw.length > DIFF_CAP;
  return { id: v.id, diff: truncated ? raw.slice(0, DIFF_CAP) : raw, files: await changedBetween(appDir, base, v.hash), truncated };
}
