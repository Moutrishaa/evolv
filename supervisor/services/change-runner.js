// The change lifecycle (PRD section 5): admit, stage, agent edits, verify, promote, discard.
// The live app is touched only by promote(), and only after verification passed. Every other
// outcome (failure, cancel) discards the staging copy and leaves the live app exactly as it was.
import crypto from 'node:crypto';
import { createWorkspace } from '../models/workspace.js';
import { createTools } from './tools.js';
import { runAgent } from './agent.js';
import { CHANGE_ERROR_STATUS as STATUS } from '../constants/changes.js';
import { REVIEW_TIMEOUT_MS, REVIEW_DIFF_CAP, MAX_REPAIR_ATTEMPTS, REPAIR_MAX_STEPS, REPAIR_MIN_REMAINING_MS } from '../constants/limits.js';
import { previewUrl } from './preview.js';


export class ChangeError extends Error {
  /** @param {string} code @param {string} message @param {number} [httpStatus] @param {Record<string, unknown>} [extra] */
  constructor(code, message, httpStatus, extra = {}) {
    super(message);
    this.name = 'ChangeError';
    this.code = code;
    this.httpStatus = httpStatus ?? /** @type {Record<string, number>} */ (STATUS)[code] ?? 500;
    this.expose = true; // the message is written for users
    Object.assign(this, extra);
  }
}

/** @param {unknown} err */
export function toChangeError(err) {
  if (err instanceof ChangeError) return err;
  const e = /** @type {any} */ (err);
  if (e && typeof e.code === 'string' && e.code in STATUS) {
    const extra = {};
    for (const k of ['rolledBack', 'restoredHealthy', 'output', 'checks']) if (e[k] !== undefined) /** @type {any} */ (extra)[k] = e[k];
    return new ChangeError(e.code, e.message, undefined, extra);
  }
  return new ChangeError('internal_error', 'Something went wrong while preparing the change. Your app was not changed.');
}

/** 128 random bits, URL-safe. Unguessable, and carries no information. */
export const newChangeId = () => crypto.randomBytes(16).toString('base64url');

/**
 * 1 to 4,000 characters of text, no control characters except newline and tab.
 * @param {unknown} text
 */
export function validateRequest(text) {
  if (typeof text !== 'string') throw new ChangeError('invalid_request', 'The request must be text.');
  const trimmed = text.trim();
  if (trimmed.length < 1) throw new ChangeError('invalid_request', 'The request is empty. Describe the change you want.');
  if (trimmed.length > 4000) throw new ChangeError('invalid_request', 'The request is too long. Keep it under 4,000 characters.');
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(trimmed)) throw new ChangeError('invalid_request', 'The request contains characters that are not allowed.');
  return trimmed;
}

/** What a browser is told when a change ends badly. @param {ChangeError} err */
function failureData(err) {
  const e = /** @type {any} */ (err);
  const unchanged = /not changed|unchanged|nothing was lost|previous version/i.test(err.message);
  // Two sentences must never run together ("...as JSON Your app was not changed").
  const sentence = /[.!?)]$/.test(err.message.trim()) ? err.message : `${err.message}.`;
  return {
    code: err.code,
    message: unchanged ? err.message : `${sentence} Your app was not changed.`,
    ...(e.output ? { output: e.output } : {}),
    ...(Array.isArray(e.checks) ? { checks: e.checks.map((/** @type {any} */ c) => ({ name: c.name, ok: c.ok, ...(c.detail ? { detail: c.detail } : {}) })) } : {}),
  };
}

export class ChangeRunner {
  /**
   * @param {{
   *   appDir: string, workspacesDir: string,
   *   provider: { assertReady: () => void, complete: Function },
   *   ledger: import('../models/ledger.js').Ledger,
   *   maxSteps: number, timeoutMs: number,
   *   verify?: (ws: any, o: { signal: AbortSignal, onCheck: (c: any) => void }) => Promise<{ ok: boolean, checks: any[], output: string, message: string }>,
   *   promote?: (a: { workspace: any, meta: any, log: (line: string) => void }) => Promise<{ id: number }>,
   *   onEvent?: (e: Record<string, unknown>) => void,
   *   log?: (line: string) => void,
   *   reviewMode?: boolean,
   *   preview?: { start: (dir: string) => Promise<unknown>, stop: () => Promise<void>, running: () => boolean },
   *   previewPort?: number,
   *   reviewTimeoutMs?: number,
   *   repair?: boolean,
   * }} o
   *   repair: a change that fails verification gets one automatic repair attempt (MVP PRD section 21).
   *   reviewMode: a verified change waits for accept() or reject() (MVP PRD section 17) instead of going live. It needs a preview.
   */
  constructor({ appDir, workspacesDir, provider, ledger, maxSteps, timeoutMs, verify, promote, onEvent = () => {}, log = () => {}, reviewMode = false, preview, previewPort, reviewTimeoutMs = REVIEW_TIMEOUT_MS, repair = false }) {
    if (reviewMode && !preview) throw new Error('Review mode needs a preview to show the change in.');
    Object.assign(this, { appDir, workspacesDir, provider, ledger, maxSteps, timeoutMs, verify, promote, onEvent, log, reviewMode, preview, previewPort, reviewTimeoutMs, repair });
    /** The change waiting for the owner's decision, or null. diff is capped. @type {{ id: string, request: string, summary: string, files: { path: string, status: string }[], diff: string, truncated: boolean, previewUrl: string, expiresAt: string }|null} */
    this.review = null;
    /** @type {{ resolve: () => void, fail: (err: Error) => void }|null} */
    this.waiting = null;
    /** @type {Promise<any>|null} */
    this.currentDone = null;
    /** @type {string|null} */
    this.activeId = null;
    /** 'agent' | 'verify' | 'promote' while a change runs, otherwise null. @type {string|null} */
    this.phase = null;
    /** Set when a new version was rolled back; cleared by the next successful change. @type {{ kind: string, message: string, at: string }|null} */
    this.notice = null;
    /** @type {AbortController|null} */
    this.controller = null;
    /** True while an undo, redo or restore runs. It is not a change: it has no id and cannot be cancelled. */
    this.locked = false;
  }

  /**
   * Runs undo, redo or restore with the runner to itself: refused as busy while a change (or another
   * such operation) is running, and no change can start until it ends (M-C2, one thing at a time).
   * @template T @param {() => Promise<T>} work @returns {Promise<T>}
   */
  async exclusive(work) {
    if (this.activeId || this.locked) throw new ChangeError('busy', 'Another change is already running. Wait for it to finish, or cancel it.');
    this.locked = true; // taken synchronously, like activeId
    try {
      return await work();
    } finally {
      this.locked = false;
    }
  }

  /**
   * Admits a change, or throws ChangeError BEFORE any staging or AI call.
   * @param {unknown} requestText
   */
  start(requestText) {
    const request = validateRequest(requestText);
    if (this.activeId || this.locked) throw new ChangeError('busy', 'Another change is already running. Wait for it to finish, or cancel it.');
    try {
      this.ledger.assertCanStartChange();
    } catch (err) {
      throw toChangeError(err);
    }
    try {
      this.provider.assertReady();
    } catch (err) {
      throw toChangeError(err);
    }

    const id = newChangeId();
    this.activeId = id; // taken synchronously: a second start in the same tick sees "busy"
    const controller = new AbortController();
    this.controller = controller;
    this.#emit('accepted', id); // synchronous, so a client can subscribe the instant it has the id

    const release = () => {
      this.review = null;
      this.waiting = null;
      this.currentDone = null;
      this.activeId = null;
      this.phase = null;
      this.controller = null;
    };
    // Terminal events are announced only after the runner is free and the workspace is gone.
    const done = this.#run(id, request, controller.signal).then(
      (result) => {
        release();
        this.notice = null;
        this.#emit('done', id, { version: result.version.id, summary: result.summary, files: result.changedFiles.map((f) => f.path), tokens: result.usage.tokens, steps: result.usage.steps });
        return result;
      },
      (err) => {
        release();
        this.#emit('failed', id, failureData(err));
        throw err;
      },
    );
    done.catch(() => {}); // the caller handles errors; this only prevents an unhandled-rejection crash
    this.currentDone = done;
    return { id, done };
  }

  /**
   * Accept the change that is waiting for review: stop the preview, then promote the verified copy.
   * Resolves with the finished change (its new version) or throws the same errors a normal promotion does.
   * Only one decision is ever taken: a second accept or a reject meanwhile gets 404.
   */
  async accept() {
    // Everything up to the return runs synchronously, so two accepts cannot both get through.
    const waiting = this.#takeDecision();
    this.phase = 'promote'; // from here on it is too late to cancel
    waiting.resolve();
    return /** @type {Promise<any>} */ (this.currentDone);
  }

  /** Reject the change that is waiting for review: nothing goes live, everything is discarded. */
  async reject() {
    const waiting = this.#takeDecision();
    const done = this.currentDone;
    waiting.fail(new ChangeError('rejected', 'You rejected this change. Your app was not changed.'));
    await done?.catch(() => {});
    return { rejected: true };
  }

  /** @returns {{ resolve: () => void, fail: (err: Error) => void }} */
  #takeDecision() {
    const waiting = this.waiting;
    if (!waiting || this.phase !== 'review') throw new ChangeError('not_found', 'No change is waiting for your approval.', 404);
    this.waiting = null;
    return waiting;
  }

  /**
   * Stops whatever is running, for supervisor shutdown: a change is cancelled (and its preview and staging copy
   * cleaned up). Once promotion has begun it is allowed to finish.
   */
  async shutdown() {
    const done = this.currentDone;
    if (this.controller && this.phase !== 'promote') this.controller.abort();
    await done?.catch(() => {});
    await this.preview?.stop();
  }

  /**
   * Keeps the verified change in a preview until the owner accepts (resolves) or rejects, cancels or lets
   * it expire (throws). The preview is always stopped before this returns or throws, so the staging copy
   * can be promoted or deleted.
   * @param {string} id @param {string} request @param {string} summary @param {string} dir
   * @param {{ path: string, status: string }[]} files @param {string} diff @param {AbortSignal} signal
   */
  async #awaitReview(id, request, summary, dir, files, diff, signal) {
    const preview = /** @type {NonNullable<typeof this.preview>} */ (this.preview);
    try {
      try {
        await preview.start(dir);
      } catch (err) {
        const text = String(/** @type {any} */ (err)?.message ?? 'The preview could not be started.');
        const sentence = /[.!?)]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`;
        throw new ChangeError('preview_failed', `${sentence} Your app was not changed.`);
      }
      if (signal.aborted) throw new ChangeError('cancelled', 'The change was cancelled.');

      const minutes = Math.max(1, Math.round(this.reviewTimeoutMs / 60000));
      const truncated = diff.length > REVIEW_DIFF_CAP;
      this.review = {
        id, request, summary, files,
        diff: truncated ? diff.slice(0, REVIEW_DIFF_CAP) : diff,
        truncated,
        previewUrl: previewUrl(/** @type {number} */ (this.previewPort)),
        expiresAt: new Date(Date.now() + this.reviewTimeoutMs).toISOString(),
      };
      this.phase = 'review';
      this.#emit('review', id, { summary, files: files.map((f) => f.path) });

      await new Promise((resolve, reject) => {
        let settled = false;
        const settle = (/** @type {() => void} */ fn) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal.removeEventListener('abort', onAbort);
          this.waiting = null;
          fn();
        };
        const onAbort = () => settle(() => reject(new ChangeError('cancelled', 'The change was cancelled.')));
        const timer = setTimeout(
          () => settle(() => reject(new ChangeError('review_expired', `The review timed out: the change was not accepted or rejected within ${minutes} minute${minutes === 1 ? '' : 's'}, so it was discarded. Your app was not changed.`))),
          this.reviewTimeoutMs,
        );
        timer.unref?.();
        signal.addEventListener('abort', onAbort, { once: true });
        if (signal.aborted) return onAbort();
        this.waiting = { resolve: () => settle(() => resolve(undefined)), fail: (err) => settle(() => reject(err)) };
      });
    } finally {
      this.review = null;
      this.waiting = null;
      await preview.stop();
    }
  }

  /**
   * Stops a running change. Returns false if there is nothing to stop, or it is too late (once
   * promotion begins the swap cannot be interrupted).
   * @param {string} id
   */
  cancel(id) {
    if (!this.activeId || id !== this.activeId || !this.controller) return false;
    if (this.phase === 'promote') return false;
    this.controller.abort();
    return true;
  }

  /** @param {string} type @param {string} changeId @param {Record<string, unknown>} [data] */
  #emit(type, changeId, data = {}) {
    this.onEvent({ ...data, type, changeId });
  }

  /** @param {string} id @param {string} request @param {AbortSignal} signal */
  async #run(id, request, signal) {
    /** @type {Awaited<ReturnType<typeof createWorkspace>>|null} */
    let ws = null;
    const cancelled = () => new ChangeError('cancelled', 'The change was cancelled.');
    try {
      ws = await createWorkspace({ appDir: this.appDir, workspacesDir: this.workspacesDir, id });
      this.#emit('staged', id);

      const startedAt = Date.now();
      this.phase = 'agent';
      const runOnce = (/** @type {Record<string, unknown>} */ extra) =>
        runAgent({
          provider: this.provider,
          tools: createTools({ root: ws.dir }),
          request,
          ledger: this.ledger,
          changeId: id,
          maxSteps: this.maxSteps,
          timeoutMs: this.timeoutMs,
          signal,
          onEvent: (e) => this.#emit(e.type, id, e),
          ...extra,
        });
      let agent = await runOnce({});
      let steps = agent.steps;
      let repairs = 0;

      /** @type {Awaited<ReturnType<typeof ws.changedFiles>>} */
      let changedFiles;
      /** @type {string} */
      let diff;
      // Verify. A change that fails gets ONE automatic repair (MVP PRD section 21): the agent is told what failed and edits
      // the same staging copy, and the result is verified again. Only a failed verification is ever repaired.
      for (;;) {
        changedFiles = await ws.changedFiles();
        if (changedFiles.length === 0) {
          throw new ChangeError('no_changes', 'The assistant finished without changing anything, so there is nothing to apply. Your app is unchanged.');
        }
        diff = await ws.diff();

        if (signal.aborted) throw cancelled();
        this.phase = 'verify';
        const verdict = await /** @type {NonNullable<typeof this.verify>} */ (this.verify)(ws, { signal, onCheck: (c) => this.#emit('verify', id, c) });
        if (verdict.ok) break;
        const extra = { output: verdict.output, checks: verdict.checks };
        const failed = (/** @type {string} */ note) =>
          new ChangeError('verify_failed', `The change did not pass the automatic checks, so your app was not changed. ${verdict.message}${note ? ` ${note}` : ''}`, undefined, extra);

        if (!this.repair) throw failed('');
        if (repairs >= MAX_REPAIR_ATTEMPTS) throw failed('Evolv also tried one automatic repair, and the checks still did not pass.');
        const remainingMs = this.timeoutMs - (Date.now() - startedAt);
        if (remainingMs < REPAIR_MIN_REMAINING_MS) throw failed('There was not enough time left to try an automatic repair.');
        try {
          this.ledger.checkBeforeCall(id); // the budget and the per-change limit still apply
        } catch (err) {
          throw failed(`No automatic repair was tried: ${toChangeError(err).message}`);
        }

        repairs++;
        this.phase = 'agent';
        this.#emit('repair', id, { attempt: repairs });
        try {
          agent = await runOnce({
            maxSteps: Math.min(REPAIR_MAX_STEPS, this.maxSteps),
            timeoutMs: remainingMs,
            repair: { summary: agent.summary, files: changedFiles, failure: verdict.message, output: verdict.output },
          });
          steps += agent.steps;
        } catch (err) {
          const e = toChangeError(err);
          if (e.code === 'cancelled') throw e;
          throw failed(`Evolv also tried an automatic repair, but it could not be completed: ${e.message}`);
        }
      }

      // Review mode: the verified change waits here, previewed, until the owner decides.
      if (this.reviewMode) await this.#awaitReview(id, request, agent.summary, ws.dir, changedFiles, diff, signal);

      if (signal.aborted) throw cancelled();
      this.phase = 'promote'; // the point of no return: cancel() now returns false
      this.#emit('promoting', id);
      const version = await /** @type {NonNullable<typeof this.promote>} */ (this.promote)({
        workspace: ws,
        meta: { request, summary: agent.summary, files: changedFiles, tokens: this.ledger.changeUsed(id) },
        log: this.log,
      });
      return { id, summary: agent.summary, changedFiles, diff, usage: { tokens: this.ledger.changeUsed(id), steps }, version };
    } catch (err) {
      const e = toChangeError(err);
      if (e.code === 'swap_failed' && /** @type {any} */ (e).rolledBack) {
        this.notice = { kind: 'rolled_back', message: e.message, at: new Date().toISOString() };
        this.log(`[supervisor] The new version did not start, so it was rolled back. ${e.message}`);
      }
      throw e;
    } finally {
      if (ws) await ws.discard().catch(() => {});
    }
  }
}
