// "Ask about a project" (MVP PRD section 23): connect a public GitHub repository, then ask questions about it.
//
// This is a SUPERVISOR feature on purpose. The sandboxed app has no secrets, no AI access and cannot read outside its
// own folder, and the AI that edits the app must never be able to add, change or call into this. So this service is
// given the repository store, the AI provider, the ledger and the progress hub, and NOTHING about app/ or the live app.
// It is separate from the change runner: a running change blocks neither a question nor a fetch.
import { parseRepoLink } from './repo-link.js';
import { askError } from './ask-error.js';
import { validateToken, scrubSecrets } from './token-scrub.js';
import { createAskTools } from './ask-tools.js';
import { runAgent, fileList } from './agent.js';
import { toChangeError, newChangeId } from './change-runner.js';
import { BudgetError } from '../models/ledger.js';
import { ASK_SYSTEM_PROMPT, ASK_NUDGE, ASK_FILE_LIST_MARKER, ASK_QUESTION_MAX_CHARS } from '../constants/ask.js';

/** @param {unknown} text */
export function validateQuestion(text) {
  if (typeof text !== 'string') throw askError('invalid_request', 'The question must be text.');
  const q = text.trim();
  if (q.length < 1) throw askError('invalid_request', 'The question is empty. Type what you want to know about the project.');
  if (q.length > ASK_QUESTION_MAX_CHARS) throw askError('invalid_request', `The question is too long. Keep it under ${ASK_QUESTION_MAX_CHARS.toLocaleString('en-US')} characters.`);
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(q)) throw askError('invalid_request', 'The question contains characters that are not allowed.');
  return q;
}

/** @param {number} ms */
const limitLabel = (ms) => (ms >= 120_000 ? `${Math.round(ms / 60_000)} minutes` : `${Math.max(1, Math.round(ms / 1000))} seconds`);
/** @param {string} s */
const sentence = (s) => (/[.!?)]$/.test(s.trim()) ? s.trim() : `${s.trim()}.`);

export class AskService {
  /**
   * @param {{
   *   repos: import('../models/repo-store.js').RepoStore,
   *   provider: { assertReady: () => void, complete: Function },
   *   ledger: import('../models/ledger.js').Ledger,
   *   hub: import('../models/event-hub.js').EventHub,
   *   maxSteps: number, tokenLimit: number, timeoutMs: number,
   *   log?: (line: string) => void,
   * }} o
   */
  constructor({ repos, provider, ledger, hub, maxSteps, tokenLimit, timeoutMs, log = () => {} }) {
    Object.assign(this, { repos, provider, ledger, hub, maxSteps, tokenLimit, timeoutMs, log });
    /** The fetch (connect or refresh) that is running. @type {{ id: string, kind: 'connect'|'refresh', phase: string, controller: AbortController, done: Promise<any> }|null} */
    this.job = null;
    /** The question that is running. @type {{ id: string, controller: AbortController, done: Promise<any> }|null} */
    this.question = null;
  }

  /** True while a question is running: the Models tab uses it to refuse an AI profile switch mid-question. */
  get busy() {
    return this.question !== null;
  }

  status() {
    const l = this.repos.limits;
    return {
      repo: this.repos.current(),
      job: this.job ? { id: this.job.id, kind: this.job.kind, phase: this.job.phase } : null,
      question: this.question ? { id: this.question.id } : null,
      limits: { maxMb: Math.round((l.maxBytes / (1024 * 1024)) * 10) / 10, maxFiles: l.maxFiles, maxFileKb: Math.round(l.maxFileBytes / 1024), askMaxSteps: this.maxSteps, askTokenLimit: this.tokenLimit },
    };
  }

  /** @param {Record<string, unknown>} event */
  #publish(event) {
    this.hub.publish(/** @type {any} */ (event));
  }

  /**
   * A fetch job: its id is random and unguessable, its progress goes to the hub, and its end is announced only after it is free.
   * @param {'connect'|'refresh'} kind @param {(signal: AbortSignal, onPhase: (p: 'fetching'|'checking') => void) => Promise<unknown>} work
   * @param {string|null} [secret]  a token this job uses: scrubbed from anything the job reports
   */
  #startJob(kind, work, secret = null) {
    const id = newChangeId();
    const controller = new AbortController();
    /** @type {NonNullable<AskService['job']>} */
    const job = { id, kind, phase: 'accepted', controller, done: /** @type {any} */ (null) };
    this.job = job;
    this.#publish({ type: 'accepted', changeId: id, kind });
    job.done = (async () => {
      try {
        const repo = await work(controller.signal, (phase) => {
          job.phase = phase;
          this.#publish({ type: phase, changeId: id });
        });
        this.job = null;
        this.#publish({ type: 'done', changeId: id, repo });
        return repo;
      } catch (err) {
        this.job = null;
        const e = /** @type {any} */ (err);
        this.#publish({ type: 'failed', changeId: id, ...(e?.expose === true ? { code: e.code, message: scrubSecrets(e.message, [secret]) } : { code: 'internal_error', message: 'Something went wrong while fetching the repository. Nothing was kept.' }) });
        throw err;
      }
    })();
    job.done.catch(() => {});
    return { id, done: job.done };
  }

  #assertIdle() {
    if (this.question) throw askError('busy', 'A question is being answered. Wait for it to finish, or cancel it.');
    if (this.job) throw askError('busy', 'The repository is still being fetched. Wait for it to finish, or cancel it.');
  }

  /** No token given (undefined, null or empty) means a public repository; anything else must be a fine-grained token. @param {unknown} token @returns {string|null} */
  #optionalToken(token) {
    return token === undefined || token === null || token === '' ? null : validateToken(token);
  }

  /** @param {unknown} url @param {unknown} [token]  a fine-grained, read-only token, for a private repository */
  connect(url, token) {
    const link = parseRepoLink(url); // refuses at once, before anything is fetched
    const t = this.#optionalToken(token);
    this.#assertIdle();
    if (this.repos.current()) throw askError('conflict', 'A repository is already connected. Remove it first, or use Refresh.');
    return this.#startJob('connect', (signal, onPhase) => this.repos.connect(link, { signal, onPhase, token: t ?? undefined }), t);
  }

  /** @param {unknown} [token]  only when the saved token was removed or no longer works */
  refresh(token) {
    const t = this.#optionalToken(token);
    this.#assertIdle();
    const info = this.repos.current();
    if (!info) throw askError('no_repository', 'No repository is connected. Paste a GitHub link and press Connect.');
    if (info.private && !info.tokenSet && !t) throw askError('token_missing', 'This is a private repository and its token was removed. Paste a new token to refresh.');
    return this.#startJob('refresh', (signal, onPhase) => this.repos.refresh({ signal, onPhase, token: t ?? undefined }), t);
  }

  /** Deletes the saved token. The copy stays. */
  async removeToken() {
    if (this.job) throw askError('busy', 'The repository is being fetched with that token. Wait for it to finish, or cancel it.');
    this.repos.removeToken();
    return { removed: true };
  }

  async remove() {
    this.#assertIdle();
    if (!this.repos.current()) throw askError('no_repository', 'No repository is connected.');
    this.repos.remove();
    return { removed: true };
  }

  /** @param {unknown} questionText */
  ask(questionText) {
    const text = validateQuestion(questionText);
    this.#assertIdle();
    const info = this.repos.current();
    const root = this.repos.filesDir();
    if (!info || !root) throw askError('no_repository', 'No repository is connected. Paste a GitHub link and press Connect first.');
    // Refused before any AI call: a spent budget, a damaged usage record, a provider with no key.
    try {
      this.ledger.assertCanStartChange();
      this.provider.assertReady();
    } catch (err) {
      throw toChangeError(err);
    }

    const id = newChangeId();
    const ledgerId = `ask-${id}`;
    const controller = new AbortController();
    const tools = createAskTools({ root });
    // The per-question cap, on top of the total budget: the same ledger, checked before every AI call.
    const limited = {
      checkBeforeCall: () => {
        this.ledger.assertCanStartChange();
        if (this.ledger.changeUsed(ledgerId) >= this.tokenLimit) throw new BudgetError('agent_limit', 'The question hit its token limit. Nothing was changed.');
      },
      record: (/** @type {string} */ cid, /** @type {{ inputTokens: number, outputTokens: number }} */ usage) => this.ledger.record(cid, usage),
    };
    const firstMessage = `The user's question about the repository "${info.name}" (branch ${info.branch}):\n\n${text}${ASK_FILE_LIST_MARKER} (hidden and protected files are not shown):\n${fileList(tools)}`;

    /** @type {NonNullable<AskService['question']>} */
    const q = { id, controller, done: /** @type {any} */ (null) };
    this.question = q;
    this.#publish({ type: 'accepted', changeId: id });
    q.done = (async () => {
      try {
        const result = await runAgent({
          provider: this.provider,
          tools,
          request: text,
          ledger: /** @type {any} */ (limited),
          changeId: ledgerId,
          maxSteps: this.maxSteps,
          timeoutMs: this.timeoutMs,
          signal: controller.signal,
          prompts: { system: ASK_SYSTEM_PROMPT, firstMessage, nudge: ASK_NUDGE },
          onEvent: (e) => this.#publish({ ...e, changeId: id }),
        });
        const f = result.finish;
        const done = { answer: f.answer, files: f.files, found: f.found, tokens: this.ledger.changeUsed(ledgerId), steps: result.steps };
        this.question = null;
        this.#publish({ type: 'done', changeId: id, ...done });
        return done;
      } catch (err) {
        this.question = null;
        const failure = this.#failure(err);
        this.#publish({ type: 'failed', changeId: id, code: failure.code, message: failure.message });
        throw err;
      }
    })();
    q.done.catch(() => {});
    return { id, done: q.done };
  }

  /** What the user is told when a question ends badly: plain words, and always that nothing was changed. @param {unknown} err */
  #failure(err) {
    const e = /** @type {any} */ (err);
    const msg = String(e?.message ?? '');
    switch (e?.code) {
      case 'cancelled':
        return { code: 'cancelled', message: 'The question was cancelled. Nothing was changed.' };
      case 'agent_limit':
        if (/ran out of time/.test(msg)) return { code: 'agent_limit', message: `The question took too long (the limit is ${limitLabel(this.timeoutMs)}). Nothing was changed.` };
        if (/steps/.test(msg)) return { code: 'agent_limit', message: `The AI used all ${this.maxSteps} steps without finding an answer. Try a more specific question. Nothing was changed.` };
        return { code: 'agent_limit', message: msg.includes('Nothing was changed') ? msg : `${sentence(msg)} Nothing was changed.` };
      case 'budget_exhausted':
        return { code: 'budget_exhausted', message: 'The token budget is spent. Raise TOKEN_BUDGET in the .env file to continue. Nothing was changed.' };
      case 'ledger_unreadable':
        return { code: 'ledger_unreadable', message: `${sentence(msg)} Nothing was changed.` };
      case 'provider_error':
        return { code: 'provider_error', message: `${sentence(msg)} Nothing was changed.` };
      default:
        this.log('[ask] a question ended with an unexpected error');
        return { code: 'internal_error', message: 'Something went wrong while answering. Nothing was changed.' };
    }
  }

  /** Stops a running fetch or question. False when there is nothing with that id. @param {string} id */
  cancel(id) {
    const target = this.job?.id === id ? this.job : this.question?.id === id ? this.question : null;
    if (!target) return false;
    target.controller.abort();
    return true;
  }

  /** For supervisor shutdown: stop everything and wait, so no git process or folder is left behind. */
  async shutdown() {
    this.job?.controller.abort();
    this.question?.controller.abort();
    await Promise.allSettled([this.job?.done, this.question?.done]);
  }
}
