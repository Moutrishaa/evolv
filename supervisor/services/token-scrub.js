// "Ask about a project", Phase 2 (private repositories): the GitHub token.
// validateToken accepts only a FINE-GRAINED token (they can be limited to one repository and to read-only access; a classic
// token with the repo scope can write). scrubSecrets removes a token, and anything shaped like a GitHub token, from any
// text that could leave the supervisor: an error, an event, a log line. Refusals never echo what was typed.
import { askError } from './ask-error.js';

export const TOKEN_PLACEHOLDER = '[token removed]';

const FINE_GRAINED = /^github_pat_[A-Za-z0-9_]{20,255}$/;
const CLASSIC_KINDS = /^gh[pousr]_/;

/** @param {unknown} input @returns {string} the token, trimmed */
export function validateToken(input) {
  if (typeof input !== 'string') throw askError('invalid_token', 'The token must be text.');
  const token = input.trim();
  if (CLASSIC_KINDS.test(token)) {
    throw askError('invalid_token', 'That looks like a classic GitHub token. Classic tokens can change your code, so Evolv only accepts fine-grained, read-only tokens. Follow the steps above to create one.');
  }
  if (!FINE_GRAINED.test(token)) {
    throw askError('invalid_token', 'That does not look like a fine-grained GitHub token. It starts with github_pat_ and has no spaces: copy it again exactly as GitHub showed it. The steps above show how to create one.');
  }
  return token;
}

/** The token as it could appear in a header or a URL. @param {string} s */
const forms = (s) => [s, encodeURIComponent(s), Buffer.from(s).toString('base64'), Buffer.from(`x-access-token:${s}`).toString('base64')];

/**
 * @param {unknown} text @param {unknown[]} [secrets] values to remove (a token the supervisor is holding)
 * @returns {string}
 */
export function scrubSecrets(text, secrets = []) {
  let out = typeof text === 'string' ? text : text === undefined || text === null ? '' : String(text);
  const list = [...new Set(secrets.filter((s) => typeof s === 'string' && s.length >= 8).flatMap((s) => forms(/** @type {string} */ (s))))].sort((a, b) => b.length - a.length);
  for (const secret of list) out = out.split(secret).join(TOKEN_PLACEHOLDER);
  return out.replace(/github_pat_[A-Za-z0-9_]{8,}/g, TOKEN_PLACEHOLDER).replace(/gh[pousr]_[A-Za-z0-9]{8,}/g, TOKEN_PLACEHOLDER);
}
