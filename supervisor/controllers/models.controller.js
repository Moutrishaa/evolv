// Console-only routes for the Models tab (MVP PRD section 20): list, add, edit, delete, activate and test
// AI profiles. None of these exist on the app origin (SEC-12). No answer ever contains an API key.
// Anything that could change which model a running change uses takes the runner's exclusive lock, so a change
// uses one profile from start to end and an edit never lands in the middle of one.
import { buildAdapter } from '../services/providers/hub.js';
import { ProviderError } from '../services/providers/anthropic.js';
import { toChangeError } from '../services/change-runner.js';

const TEST_TIMEOUT_MS = 30_000;
const TEST_LEDGER_ID = 'model-test';

/**
 * @param {{
 *   store: import('../models/ai-profiles.js').ProfileStore,
 *   ledger: { assertCanStartChange: () => void, record: Function },
 *   changes: { exclusive: <T>(work: () => Promise<T>) => Promise<T> },
 *   baseUrlOverride?: string,
 *   retryDelayMs?: number,
 * }} o
 */
export function createModelsController({ store, ledger, changes, baseUrlOverride, retryDelayMs }) {
  const view = () => ({ status: 200, body: store.list() });
  return {
    'GET /models': () => view(),

    'POST /models': async (_req, { readJson }) => ({ status: 201, body: { profile: store.create(await readJson()), ...store.list() } }),

    'PUT /models/:id': async (_req, { params, readJson }) => {
      const input = await readJson();
      return changes.exclusive(async () => ({ status: 200, body: { profile: store.update(params.id, input), ...store.list() } }));
    },

    'POST /models/:id/activate': (_req, { params }) => changes.exclusive(async () => ({ status: 200, body: store.activate(params.id) })),

    'DELETE /models/:id': (_req, { params }) =>
      changes.exclusive(async () => {
        store.remove(params.id);
        return { status: 200, body: { deleted: true, ...store.list() } };
      }),

    // One tiny real call, so a wrong key, address or model name shows up here and not in the middle of a change.
    // It costs a few tokens and is counted in the ledger like any other call. A failure is an answer, not an error.
    'POST /models/:id/test': async (_req, { params }) => {
      const profile = store.get(params.id);
      try {
        ledger.assertCanStartChange(); // no call when the budget is spent or the usage record is damaged
      } catch (err) {
        throw toChangeError(err);
      }
      const started = Date.now();
      try {
        const adapter = /** @type {any} */ (buildAdapter(profile, { baseUrlOverride, retryDelayMs }));
        adapter.assertReady();
        const res = await adapter.complete({
          system: 'You are a connection test. Reply with the single word ok.',
          messages: [{ role: 'user', content: 'ping' }],
          tools: [],
          signal: AbortSignal.timeout(TEST_TIMEOUT_MS),
        });
        try {
          ledger.record(TEST_LEDGER_ID, res.usage);
        } catch {
          /* a damaged ledger is reported by the next change */
        }
        return { status: 200, body: { ok: true, model: profile.model, ms: Date.now() - started, tokens: res.usage.inputTokens + res.usage.outputTokens } };
      } catch (err) {
        if (!(err instanceof ProviderError)) throw err;
        const e = /** @type {any} */ (err);
        if (e.estimatedInputTokens > 0) {
          try {
            ledger.record(TEST_LEDGER_ID, { inputTokens: e.estimatedInputTokens, outputTokens: 0 });
          } catch {
            /* as above */
          }
        }
        return { status: 200, body: { ok: false, message: e.aborted ? 'The test took too long and was stopped.' : e.message } };
      }
    },
  };
}
