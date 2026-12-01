// Console-only routes (they need the bearer token): status, logs, and the version history with
// undo, redo, restore and diff. None of these exist on the app origin (SEC-12).
import { listVersions, planOperation, diffVersion, undoableVersion, redoableVersion, VersionError } from '../models/versions.js';
import { toChangeError } from '../services/change-runner.js';

/** What the console may see of a version: never the git hash or the redo bookkeeping. @param {import('../models/versions.js').Version} v */
const publicVersion = ({ hash: _hash, redo: _redo, ...rest }) => rest;

/** A version id from a URL: digits only. Anything else is "no such version". @param {string} raw */
const versionId = (raw) => (/^\d{1,9}$/.test(raw) ? Number(raw) : NaN);

/**
 * @param {{
 *   appDir: string,
 *   app: { status: () => any, logs: { lines: () => string[] } },
 *   ledger: { snapshot: () => unknown },
 *   changes: { notice: unknown, activeId: string|null, phase: string|null, review: any, exclusive: <T>(work: () => Promise<T>) => Promise<T>, accept: () => Promise<any>, reject: () => Promise<unknown> },
 *   reviewMode?: boolean,
 *   liveUrl?: string,
 *   applyPlan: (plan: any) => Promise<import('../models/versions.js').Version>,
 *   ai: unknown | (() => unknown),
 *   demo?: unknown,
 * }} o
 *   applyPlan verifies the planned version and puts it live (promote.js applyVersion), rolling back if it does not start.
 */
export function createConsoleController({ appDir, app, ledger, changes, applyPlan, ai, demo, reviewMode = false, liveUrl = '' }) {
  /**
   * Plans and applies one undo, redo or restore with the runner to itself.
   * @param {'undo'|'redo'|'restore'} op @param {unknown} [id]
   */
  const operate = async (op, id) => {
    try {
      const version = await changes.exclusive(async () => applyPlan(await planOperation(appDir, op, id)));
      changes.notice = null; // the app is on a version that just started healthy
      return { status: 200, body: { version: publicVersion(version) } };
    } catch (err) {
      if (err instanceof VersionError) throw err;
      const e = toChangeError(err);
      if (e.code === 'swap_failed' && /** @type {any} */ (e).rolledBack) {
        changes.notice = { kind: 'rolled_back', message: e.message, at: new Date().toISOString() };
      }
      throw e;
    }
  };

  return {
    'GET /status': async () => {
      const versions = await listVersions(appDir);
      const st = app.status();
      return {
        status: 200,
        body: {
          app: { ...st, uptimeMs: st.state === 'running' && st.startedAt ? Date.now() - st.startedAt : 0 },
          version: { current: versions[0]?.id ?? null, count: versions.length },
          budget: ledger.snapshot(),
          notice: changes.notice,
          // The running change, so the console can offer Cancel. The console origin needs the token; app pages never see this.
          change: changes.activeId ? { id: changes.activeId, phase: changes.phase } : null,
          mode: demo ? 'demo' : 'normal',
          reviewMode,
          ai: typeof ai === 'function' ? ai() : ai, // a function when the active AI profile can change at run time
          node: process.version,
        },
      };
    },
    'GET /logs': () => ({ status: 200, body: { lines: app.logs.lines() } }),

    // History, newest first. undoable / redoable are the version an undo would remove / a redo would bring back.
    'GET /versions': async () => {
      const versions = await listVersions(appDir);
      return { status: 200, body: { current: versions[0]?.id ?? null, undoable: undoableVersion(versions), redoable: redoableVersion(versions), versions: versions.map(publicVersion) } };
    },
    'GET /versions/:id/diff': async (_req, { params }) => ({ status: 200, body: await diffVersion(appDir, versionId(params.id)) }),
    'POST /versions/undo': () => operate('undo'),
    'POST /versions/redo': () => operate('redo'),
    'POST /versions/:id/restore': (_req, { params }) => operate('restore', versionId(params.id)),

    // Review mode: the change waiting for the owner. Accept and Reject are console-only on purpose (SEC-14):
    // the chat widget is AI-written, and it must never be able to approve its own change.
    'GET /review': () => ({ status: 200, body: { review: changes.review ? { ...changes.review, liveUrl } : null } }),
    'POST /review/accept': async () => ({ status: 200, body: { version: publicVersion((await changes.accept()).version) } }),
    'POST /review/reject': async () => ({ status: 200, body: await changes.reject() }),
  };
}
