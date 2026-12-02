// The READ-ONLY tools: list_files, read_file and search, and the helpers they share. Both the editing agent (tools.js)
// and the question-answering mode ("Ask about a project", ask-tools.js) build on this file. Nothing here can write,
// create or delete anything: it only reads, and every path goes through the path guard first.
//
// Deliberate change from the full PRD: `search` matches literal text, not a regular
// expression. An AI-written regex could freeze the supervisor, and the recovery console with it.
import fs from 'node:fs';
import path from 'node:path';
import { resolveInRoot, isProtected, PathGuardError } from '../security/pathguard.js';
import { LIMITS } from '../constants/limits.js';

/** One wording for "missing", "protected" and "escapes the workspace", so they cannot be told apart. */
export const notFoundMessage = (/** @type {string} */ p) => `Not found: ${p}`;

/** A tool-level failure with a message that is safe to show the model. */
export class ToolError extends Error {}

/** @param {string} s */
function capResult(s) {
  if (s.length <= LIMITS.maxResultChars) return s;
  return s.slice(0, LIMITS.maxResultChars) + `\n[output cut at ${LIMITS.maxResultChars} characters]`;
}

export const ok = (/** @type {string} */ content, extra = {}) => ({ ok: true, content: capResult(content), ...extra });
export const fail = (/** @type {string} */ message) => ({ ok: false, content: capResult(`Error: ${message}`) });

/**
 * Turn the guard's verdict into text for the model. Protected places are reported exactly
 * like missing ones, so the model cannot even learn that they exist.
 * @param {string} root @param {unknown} userPath @param {{ allowRoot?: boolean, forWrite?: boolean }} [opts]
 */
export function guard(root, userPath, { allowRoot = false, forWrite = false } = {}) {
  try {
    return resolveInRoot(root, userPath, { allowRoot });
  } catch (err) {
    if (!(err instanceof PathGuardError)) throw err;
    if (err.code === 'protected') {
      throw new ToolError(forWrite ? 'That location is reserved and cannot be written.' : notFoundMessage(String(userPath)));
    }
    if (err.code === 'symlink') throw new ToolError(notFoundMessage(String(userPath)));
    throw new ToolError(err.message);
  }
}

/** @param {unknown} v @param {string} name */
export function needString(v, name) {
  if (typeof v !== 'string') throw new ToolError(`"${name}" must be text.`);
  return v;
}

/** @param {unknown} v @param {string} name */
function optionalLine(v, name) {
  if (v === undefined) return undefined;
  if (!Number.isInteger(v) || /** @type {number} */ (v) < 1) throw new ToolError(`"${name}" must be a whole number, 1 or more.`);
  return /** @type {number} */ (v);
}

/** @param {string} abs @param {string} rel @param {number} maxBytes */
export function readText(abs, rel, maxBytes) {
  let st;
  try {
    st = fs.statSync(abs);
  } catch {
    throw new ToolError(notFoundMessage(rel));
  }
  if (!st.isFile()) throw new ToolError(`${rel} is a folder, not a file.`);
  if (st.size > maxBytes) throw new ToolError(`${rel} is too large to read (${st.size} bytes).`);
  const buf = fs.readFileSync(abs);
  if (buf.includes(0)) throw new ToolError(`${rel} looks like a binary file, which cannot be read.`);
  return buf.toString('utf8');
}

/** @param {string} text */
export function splitLines(text) {
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines.map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l));
}

export const READ_DEFINITIONS = [
  {
    name: 'list_files',
    description: 'List one folder of the app (not recursive). Folders end with "/".',
    input_schema: {
      type: 'object',
      properties: { dir: { type: 'string', description: 'Folder, relative to the app root. Omit for the root.' } },
    },
  },
  {
    name: 'read_file',
    description: 'Read a text file with line numbers (at most 2000 lines; use from_line and to_line for more).',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path relative to the app root, forward slashes.' },
        from_line: { type: 'integer', minimum: 1 },
        to_line: { type: 'integer', minimum: 1 },
      },
      required: ['path'],
    },
  },
  {
    name: 'search',
    description: 'Find literal text (not a regex) in the app files. At most 100 matches as path:line: text.',
    input_schema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Exact text, case-sensitive, 1 to 200 characters.' },
        dir: { type: 'string', description: 'Only search this folder.' },
      },
      required: ['pattern'],
    },
  },
];

/**
 * @param {{ root: string, onFile?: (rel: string) => void }} o  root = absolute path of the folder the tools may read.
 *   onFile is told which files were read or matched, so a caller can know what an answer really looked at.
 * @returns {Record<'list_files'|'read_file'|'search', (input: any) => { ok: boolean, content: string, file?: string }>}
 */
export function createReadImpl({ root, onFile = () => {} }) {
  return {
    list_files(input) {
      const { abs, rel, segments } = guard(root, input.dir, { allowRoot: true });
      let entries;
      try {
        if (!fs.statSync(abs).isDirectory()) throw new Error('not a dir');
        entries = fs.readdirSync(abs, { withFileTypes: true });
      } catch {
        throw new ToolError(notFoundMessage(rel || '.'));
      }
      const shown = entries
        .filter((e) => !e.name.startsWith('.') && !e.isSymbolicLink() && !isProtected([...segments, e.name]))
        .map((e) => ({ name: e.name, dir: e.isDirectory(), size: e.isDirectory() ? 0 : fs.statSync(path.join(abs, e.name)).size }))
        .sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));
      const lines = shown.slice(0, LIMITS.maxListEntries).map((e) => (e.dir ? `${e.name}/` : `${e.name} (${e.size} bytes)`));
      if (shown.length > LIMITS.maxListEntries) lines.push(`[showing ${LIMITS.maxListEntries} of ${shown.length} entries]`);
      return ok(lines.join('\n') || '(empty folder)', { file: rel || '.' });
    },

    read_file(input) {
      const { abs, rel } = guard(root, input.path);
      const from = optionalLine(input.from_line, 'from_line') ?? 1;
      const toRequested = optionalLine(input.to_line, 'to_line');
      if (toRequested !== undefined && toRequested < from) throw new ToolError('"to_line" must not be smaller than "from_line".');
      const lines = splitLines(readText(abs, rel, LIMITS.maxFileReadBytes));
      onFile(rel);
      if (lines.length === 0) return ok('(empty file)', { file: rel });
      if (from > lines.length) throw new ToolError(`${rel} has only ${lines.length} lines.`);
      const wanted = toRequested ?? from + LIMITS.maxReadLines - 1;
      const to = Math.min(wanted, lines.length, from + LIMITS.maxReadLines - 1);
      const body = lines
        .slice(from - 1, to)
        .map((l, i) => `${String(from + i).padStart(5)}\t${l}`)
        .join('\n');
      const note =
        to < lines.length && (toRequested === undefined || toRequested > to)
          ? `\n[showing lines ${from}-${to} of ${lines.length}; use from_line and to_line to read more]`
          : '';
      return ok(body + note, { file: rel });
    },

    search(input) {
      const pattern = needString(input.pattern, 'pattern');
      if (pattern.length < 1 || pattern.length > LIMITS.maxPatternChars) throw new ToolError(`"pattern" must be 1 to ${LIMITS.maxPatternChars} characters.`);
      const { abs, rel, segments } = guard(root, input.dir, { allowRoot: true });
      try {
        if (!fs.statSync(abs).isDirectory()) throw new Error('not a dir');
      } catch {
        throw new ToolError(notFoundMessage(rel || '.'));
      }
      const matches = [];
      /** @type {Set<string>} */
      const matchedFiles = new Set();
      let filesSeen = 0;
      let truncated = false;
      /** @param {string} dirAbs @param {string[]} segs */
      const walk = (dirAbs, segs) => {
        const entries = fs.readdirSync(dirAbs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
        for (const e of entries) {
          if (truncated) return;
          if (e.name.startsWith('.') || e.isSymbolicLink()) continue;
          const childSegs = [...segs, e.name];
          if (isProtected(childSegs)) continue;
          const childAbs = path.join(dirAbs, e.name);
          if (e.isDirectory()) walk(childAbs, childSegs);
          else if (e.isFile()) {
            if (++filesSeen > LIMITS.maxSearchFiles) return void (truncated = true);
            let buf;
            try {
              if (fs.statSync(childAbs).size > LIMITS.maxSearchFileBytes) continue;
              buf = fs.readFileSync(childAbs);
            } catch {
              continue;
            }
            if (buf.includes(0)) continue;
            const lines = splitLines(buf.toString('utf8'));
            for (let i = 0; i < lines.length; i++) {
              if (!lines[i].includes(pattern)) continue;
              if (matches.length >= LIMITS.maxSearchMatches) return void (truncated = true);
              const text = lines[i].trim().slice(0, LIMITS.maxMatchLineChars);
              matches.push(`${childSegs.join('/')}:${i + 1}: ${text}`);
              matchedFiles.add(childSegs.join('/'));
            }
          }
        }
      };
      walk(abs, segments);
      for (const f of matchedFiles) onFile(f);
      if (matches.length === 0) return ok('(no matches)');
      const note = truncated ? `\n[showing the first ${LIMITS.maxSearchMatches} matches; narrow the search with dir or a longer pattern]` : '';
      return ok(matches.join('\n') + note);
    },
  };
}
