// The provider the change runner talks to. It has the same interface as a real adapter (assertReady, complete)
// but builds the adapter from whichever AI profile is active at that moment (MVP PRD section 20).
// Switching is only allowed while no change is running (the console routes take the runner's exclusive lock),
// so one change always uses one profile from start to end.
import { AnthropicProvider, ProviderError } from './anthropic.js';
import { OpenAIProvider } from './openai.js';
import { isLoopbackHostname } from './base-url.js';

/**
 * @param {import('../../models/ai-profiles.js').Profile} profile
 * @param {{ baseUrlOverride?: string, retryDelayMs?: number }} [seam]  code-level test seams, never read from .env
 */
export function buildAdapter(profile, { baseUrlOverride, retryDelayMs } = {}) {
  if (profile.provider === 'openai') {
    return new OpenAIProvider({ apiKey: profile.apiKey, model: profile.model, baseUrl: baseUrlOverride ?? /** @type {string} */ (profile.baseUrl), retryDelayMs });
  }
  return new AnthropicProvider({ apiKey: profile.apiKey, model: profile.model, baseUrl: baseUrlOverride, retryDelayMs });
}

/** Where requests for this profile go, and which model. Never the key. @param {import('../../models/ai-profiles.js').Profile} p @param {string} [override] */
export function describeProfile(p, override) {
  const host = override ? new URL(override).host : p.baseUrl ? new URL(p.baseUrl).host : 'api.anthropic.com';
  return { provider: p.provider, model: p.model, host };
}

/**
 * @param {{ store: import('../../models/ai-profiles.js').ProfileStore, baseUrlOverride?: string, retryDelayMs?: number }} o
 */
export function createProviderHub({ store, baseUrlOverride, retryDelayMs }) {
  const current = () => buildAdapter(store.active(), { baseUrlOverride, retryDelayMs });
  return {
    /** Plain words, naming the profile and where to fix it. A key is optional only for a server on this computer. */
    assertReady() {
      const p = store.active(); // throws "profiles file damaged" in plain words
      const local = p.provider === 'openai' && isLoopbackHostname(new URL(/** @type {string} */ (p.baseUrl)).hostname);
      if (!p.apiKey && !local) {
        throw new ProviderError(
          p.fromEnv
            ? 'No AI key is set. Add AI_API_KEY=... to the .env file and restart Evolv, or add a model with a key in the Models tab of the recovery console.'
            : `The active AI profile "${p.name}" has no API key. Open the Models tab in the recovery console and add one.`,
        );
      }
    },
    /** @param {Parameters<AnthropicProvider['complete']>[0] & { onWait?: Function }} args */
    complete(args) {
      return /** @type {any} */ (current()).complete(args);
    },
    describe() {
      return describeProfile(store.active(), baseUrlOverride);
    },
  };
}
