// "Ask about a project": the link is typed by the user, so it is validated strictly before anything is fetched.
// Accepted: https://github.com/<owner>/<repo>, optionally with ".git" or "/tree/<branch>". Nothing else.
// The result is rebuilt from the parts, so the address given to git can contain nothing but host, owner and repo.
import { ApiError } from '../middleware/http.js';
import { LINK_MAX_CHARS, BRANCH_MAX_CHARS, OWNER_RE, REPO_NAME_RE, BRANCH_RE } from '../constants/ask.js';

const PREFIX = 'https://github.com/';
const MESSAGE = "That link isn't a public GitHub repository. Paste a link like https://github.com/owner/name.";
const reject = () => new ApiError(400, 'invalid_link', MESSAGE); // never echoes what was typed

/** @param {string} branch */
function validBranch(branch) {
  if (branch.length < 1 || branch.length > BRANCH_MAX_CHARS || !BRANCH_RE.test(branch)) return false;
  if (branch.includes('..') || branch.includes('//') || branch.startsWith('-') || branch.endsWith('.lock') || branch.endsWith('.')) return false;
  return branch.split('/').every((seg) => seg !== '' && !seg.startsWith('.') && !seg.endsWith('.lock'));
}

/**
 * @param {unknown} input
 * @returns {{ owner: string, repo: string, branch: string|null, url: string, name: string }}
 */
export function parseRepoLink(input) {
  if (typeof input !== 'string') throw reject();
  const text = input.trim(); // a pasted newline or space at either end; anything inside is refused below
  if (text.length < PREFIX.length + 3 || text.length > LINK_MAX_CHARS) throw reject();
  if (!text.startsWith(PREFIX)) throw reject(); // https and github.com, exactly: no other host, scheme, port or login
  const rest = text.slice(PREFIX.length);
  if (!/^[A-Za-z0-9._\/-]+$/.test(rest)) throw reject(); // no ?, #, %, @, :, backslash, space, control or non-ASCII character

  const parts = (rest.endsWith('/') ? rest.slice(0, -1) : rest).split('/');
  if (parts.some((p) => p === '')) throw reject();
  const [owner, repoRaw] = parts;
  let branch = null;
  if (parts.length === 2) {
    /* plain */
  } else if (parts.length >= 4 && parts[2] === 'tree') {
    branch = parts.slice(3).join('/');
    if (!validBranch(branch)) throw reject();
  } else {
    throw reject(); // a file page, issues, pull requests, archives, ...
  }

  const repo = repoRaw.endsWith('.git') ? repoRaw.slice(0, -4) : repoRaw;
  if (!OWNER_RE.test(owner)) throw reject();
  if (!REPO_NAME_RE.test(repo) || repo === '.' || repo === '..' || repo.includes('..')) throw reject();
  return { owner, repo, branch, url: `${PREFIX}${owner}/${repo}`, name: `${owner}/${repo}` };
}
