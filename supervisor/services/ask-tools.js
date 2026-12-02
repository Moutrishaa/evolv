// The tools for "Ask about a project" (MVP PRD section 23): READ-ONLY, by construction.
// There are exactly four: list_files, read_file, search and finish. This file imports only the read tools, so no
// code that could write, change or remove a file is even loaded into this mode, not even a disabled one.
// Every path goes through the path guard, pointed at the repository copy, and a tool error is a result, never an exception.
import { ToolError, ok, fail, guard, createReadImpl } from './read-tools.js';
import { ASK_ANSWER_MAX_CHARS, ASK_MAX_FILES_USED } from '../constants/ask.js';

export const ASK_DEFINITIONS = [
  {
    name: 'list_files',
    description: 'List one folder of the repository (not recursive). Folders end with "/".',
    input_schema: {
      type: 'object',
      properties: { dir: { type: 'string', description: 'Folder, relative to the repository root. Omit for the root.' } },
    },
  },
  {
    name: 'read_file',
    description: 'Read a text file with line numbers (at most 2000 lines; use from_line and to_line for more).',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path relative to the repository root, forward slashes.' },
        from_line: { type: 'integer', minimum: 1 },
        to_line: { type: 'integer', minimum: 1 },
      },
      required: ['path'],
    },
  },
  {
    name: 'search',
    description: 'Find literal text (not a regex) in the repository files. At most 100 matches as path:line: text.',
    input_schema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Exact text, case-sensitive, 1 to 200 characters.' },
        dir: { type: 'string', description: 'Only search this folder.' },
      },
      required: ['pattern'],
    },
  },
  {
    name: 'finish',
    description: 'Give the final answer. answer: short, plain words for a non-developer. files_used: the paths you relied on. found: false if the repository does not contain the answer.',
    input_schema: {
      type: 'object',
      properties: {
        answer: { type: 'string' },
        files_used: { type: 'array', items: { type: 'string' } },
        found: { type: 'boolean', description: 'true if the repository answers the question, false if it does not.' },
      },
      required: ['answer', 'files_used', 'found'],
    },
  },
];

/**
 * @param {{ root: string }} o  root = absolute path of the repository copy
 */
export function createAskTools({ root }) {
  /** Every file the model really read or found by searching: only these may be cited. @type {Set<string>} */
  const seen = new Set();
  const reads = createReadImpl({ root, onFile: (rel) => seen.add(rel) });

  /** @type {Record<string, (input: any) => { ok: boolean, content: string, finish?: any, file?: string }>} */
  const impl = {
    list_files: reads.list_files,
    read_file: reads.read_file,
    search: reads.search,

    finish(input) {
      const answer = typeof input.answer === 'string' ? input.answer.trim() : '';
      if (answer === '') throw new ToolError('"answer" must be the answer for the user, written in plain words.');
      /** @type {string[]} */
      const files = [];
      if (Array.isArray(input.files_used)) {
        for (const raw of input.files_used) {
          if (files.length >= ASK_MAX_FILES_USED) break;
          if (typeof raw !== 'string' || raw === '') continue;
          try {
            const { rel } = guard(root, raw);
            if (seen.has(rel) && !files.includes(rel)) files.push(rel); // a made-up, hidden or unread file is dropped, not cited
          } catch {
            /* refused by the path guard: not cited */
          }
        }
      }
      const text = answer.length > ASK_ANSWER_MAX_CHARS ? `${answer.slice(0, ASK_ANSWER_MAX_CHARS - 3)}...` : answer;
      const found = input.found !== false;
      return ok('Finished.', { finish: { summary: text, answer: text, files, found } });
    },
  };

  return {
    definitions: ASK_DEFINITIONS,
    /**
     * Runs a tool. Never throws. Any name that is not one of the four is refused.
     * @param {unknown} name @param {unknown} input
     */
    execute(name, input) {
      try {
        if (typeof name !== 'string' || !Object.hasOwn(impl, name)) return fail(`Unknown tool "${String(name)}".`);
        if (input === null || typeof input !== 'object' || Array.isArray(input)) return fail('The tool input must be an object.');
        return impl[name](input);
      } catch (err) {
        if (err instanceof ToolError) return fail(err.message);
        return fail('The tool failed unexpectedly. Try a different approach.');
      }
    },
  };
}
