// "Ask about a project" routes (MVP PRD section 23). CONSOLE origin only: they need the bearer token and the strict
// Origin like every other console route, and they are never added to the app origin's route table (SEC-12), so a page
// served from port 3000 cannot reach any of them.
//   GET    /ask/repo               what is connected, what is running, the limits
//   POST   /ask/repo               connect {url, token?}      -> 202 {id}   (progress on /ask/jobs/:id/events)
//                                  token: a fine-grained read-only GitHub token, for a private repository. It is saved on the
//                                  supervisor side only and never sent back: GET /ask/repo shows two yes/no flags, nothing more.
//   POST   /ask/repo/refresh       fetch the same repository again {token?} -> 202 {id}
//   DELETE /ask/repo               remove the copy (and its token)
//   DELETE /ask/token              remove only the saved token
//   POST   /ask/questions          ask {question}             -> 202 {id}
//   POST   /ask/jobs/:id/cancel    stop a fetch or a question
//   GET    /ask/jobs/:id/events    progress and the result, as Server-Sent Events
// Ids are 128-bit random, like change ids.
import { askError } from '../services/ask-error.js';
import { ApiError } from '../middleware/http.js';

/**
 * @param {{ service: import('../services/ask-service.js').AskService, hub: import('../models/event-hub.js').EventHub }} o
 */
export function createAskRoutes({ service, hub }) {
  /** @param {unknown} body @param {string} example */
  const object = (body, example) => {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw askError('invalid_request', `Send a JSON object like ${example}.`);
    return /** @type {Record<string, unknown>} */ (body);
  };
  return {
    'GET /ask/repo': () => ({ status: 200, body: service.status() }),

    'POST /ask/repo': async (_req, ctx) => {
      const body = object(await ctx.readJson(), '{"url": "https://github.com/owner/name"}');
      const { id } = service.connect(body.url, body.token); // throws: invalid_link, invalid_token, busy, conflict
      return { status: 202, body: { id } };
    },

    'POST /ask/repo/refresh': async (req, ctx) => {
      // The body is optional: it only carries a new token for a private repository.
      const body = req.headers['content-type'] ? await ctx.readJson() : {};
      const token = body && typeof body === 'object' && !Array.isArray(body) ? /** @type {Record<string, unknown>} */ (body).token : undefined;
      return { status: 202, body: { id: service.refresh(token).id } }; // throws: no_repository, token_missing, invalid_token, busy
    },

    'DELETE /ask/repo': async () => ({ status: 200, body: await service.remove() }),

    'DELETE /ask/token': async () => ({ status: 200, body: await service.removeToken() }),

    'POST /ask/questions': async (_req, ctx) => {
      const body = object(await ctx.readJson(), '{"question": "What does this project do?"}');
      const { id } = service.ask(body.question); // throws: invalid_request, busy, no_repository, budget, provider
      return { status: 202, body: { id } };
    },

    'POST /ask/jobs/:id/cancel': (_req, { params }) => {
      if (!service.cancel(params.id)) throw askError('not_found', 'Nothing is running with that id.');
      return { status: 200, body: { cancelled: true } };
    },

    'GET /ask/jobs/:id/events': (_req, { params }) => {
      const verdict = hub.check(params.id);
      if (verdict === 'unknown') throw askError('not_found', 'There is nothing with that id.');
      if (verdict === 'too_many') throw new ApiError(429, 'rate_limited', 'Too many progress streams are open.');
      return { status: 200, stream: (/** @type {any} */ res, /** @type {any} */ req) => hub.subscribe(params.id, res, req) };
    },
  };
}
