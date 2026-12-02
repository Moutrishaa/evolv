// The seven agent tools (PRD section 7). They reach only the staging workspace, every path
// goes through the path guard, and a tool error is a result, never an exception.
//
// Deliberate change from the full PRD: `search` matches literal text, not a regular
// expression. An AI-written regex could freeze the supervisor, and the recovery console with it.
import fs from 'node:fs';
import path from 'node:path';
import { LIMITS } from '../constants/limits.js';
import { ToolError, ok, fail, guard, needString, readText, splitLines, READ_DEFINITIONS, createReadImpl } from './read-tools.js';
export { LIMITS };

export const DEFINITIONS = [
  ...READ_DEFINITIONS, // list_files, read_file, search: shared with the question-answering mode
  {
    name: 'write_file',
    description: 'Create or fully replace a file (max 200 KB). Folders are created.',
    input_schema: {
      type: 'object',
      properties: { path: { type: 'string' }, content: { type: 'string' } },
      required: ['path', 'content'],
    },
  },
  {
    name: 'edit_file',
    description: 'Replace text in a file. old_text must appear EXACTLY ONCE or the edit is refused; add surrounding text to make it unique.',
    input_schema: {
      type: 'object',
      properties: { path: { type: 'string' }, old_text: { type: 'string' }, new_text: { type: 'string' } },
      required: ['path', 'old_text', 'new_text'],
    },
  },
  {
    name: 'delete_file',
    description: 'Delete a file (not server.js or evolv.json).',
    input_schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  },
  {
    name: 'finish',
    description: 'Call when the change is complete, with ONE sentence a non-developer would understand.',
    input_schema: { type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'] },
  },
];

/** Lines of old_text without line-ending noise or blank lines at either end. @param {string} oldText */
function oldLinesOf(oldText) {
  const lines = oldText.replace(/\r/g, '').split('\n');
  while (lines.length && lines[0].trim() === '') lines.shift();
  while (lines.length && lines[lines.length - 1].trim() === '') lines.pop();
  return lines;
}

/**
 * Where whole lines of the file equal the lines of old_text once indentation and trailing spaces are ignored.
 * @param {string} text @param {string} oldText
 */
function looseLineMatch(text, oldText) {
  const oldLines = oldLinesOf(oldText);
  const fileLines = text.split('\n');
  /** @type {number[]} */
  const hits = [];
  if (oldLines.length) {
    const want = oldLines.map((l) => l.trim());
    for (let i = 0; i + want.length <= fileLines.length; i++) {
      if (want.every((w, j) => fileLines[i + j].replace(/\r/g, '').trim() === w)) hits.push(i);
    }
  }
  return { oldLines, fileLines, hits };
}

/** Replaces the one loosely matched block, keeping the file's own indentation and line endings. */
function writeLoose(/** @type {string} */ abs, /** @type {string} */ rel, /** @type {string} */ text, /** @type {any} */ loose, /** @type {string} */ newText) {
  const { oldLines, fileLines, hits } = loose;
  const i = hits[0];
  const k = oldLines.length;
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const indentOf = (/** @type {string} */ l) => /^[ \t]*/.exec(l)?.[0] ?? '';
  const fileIndent = indentOf(fileLines[i]);
  const oldIndent = indentOf(oldLines[0]);
  const start = fileLines.slice(0, i).reduce((n, l) => n + l.length + 1, 0);
  let end = start + fileLines.slice(i, i + k).join('\n').length;
  if (fileLines[i + k - 1].endsWith('\r')) end -= 1; // keep the line's own CR
  const replacement = newText
    .replace(/\r\n/g, '\n')
    .replace(/\n$/, '')
    .split('\n')
    .map((l) => (l.trim() === '' ? l : l.startsWith(oldIndent) ? fileIndent + l.slice(oldIndent.length) : l))
    .join(eol);
  const result = text.slice(0, start) + replacement + text.slice(end);
  if (Buffer.byteLength(result, 'utf8') > LIMITS.maxWriteBytes) throw new ToolError('The edited file would be larger than 200 KB.');
  fs.writeFileSync(abs, result, 'utf8');
  return ok(`Edited ${rel} (old_text matched ignoring indentation).`, { file: rel });
}

/** "Not found", plus the real lines where old_text's first line is, so the next try can copy them. */
function notFoundWithHint(/** @type {string} */ rel, /** @type {string} */ text, /** @type {string} */ oldText) {
  const base = `old_text not found in ${rel}. It must match the file exactly, including spaces and line breaks.`;
  const oldLines = oldLinesOf(oldText);
  if (!oldLines.length) return `${base} Read the file again.`;
  const first = oldLines[0].trim();
  const fileLines = text.split('\n').map((l) => l.replace(/\r/g, ''));
  const at = fileLines.findIndex((l) => l.trim() === first);
  if (at < 0) return `${base} Read the file again.`;
  const shown = fileLines
    .slice(at, at + Math.min(oldLines.length, 6))
    .map((l, j) => `${at + 1 + j}: ${l.length > 160 ? `${l.slice(0, 160)}...` : l}`)
    .join('\n');
  return `${base} Its first line is at line ${at + 1}, where the file has:\n${shown}\nCopy the text exactly from there.`;
}

/**
 * @param {{ root: string }} o  root = absolute path of the staging workspace
 */
export function createTools({ root }) {
  /** @type {Record<string, (input: any) => { ok: boolean, content: string, finish?: { summary: string }, file?: string }>} */
  const impl = {
    ...createReadImpl({ root }), // list_files, read_file, search

    write_file(input) {
      const { abs, rel } = guard(root, input.path, { forWrite: true });
      const content = needString(input.content, 'content');
      if (Buffer.byteLength(content, 'utf8') > LIMITS.maxWriteBytes) throw new ToolError('The content is too large: the limit is 200 KB.');
      if (content.includes('\0')) throw new ToolError('The content contains a NUL byte; only text files are allowed.');
      let existed = false;
      try {
        const st = fs.statSync(abs);
        if (st.isDirectory()) throw new ToolError(`${rel} is a folder.`);
        existed = true;
      } catch (err) {
        if (err instanceof ToolError) throw err;
      }
      try {
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, content, 'utf8');
      } catch {
        throw new ToolError(`Could not write ${rel}.`);
      }
      return ok(`${existed ? 'Overwrote' : 'Created'} ${rel} (${Buffer.byteLength(content, 'utf8')} bytes).`, { file: rel });
    },

    edit_file(input) {
      const { abs, rel } = guard(root, input.path);
      const oldText = needString(input.old_text, 'old_text');
      const newText = needString(input.new_text, 'new_text');
      if (oldText === '') throw new ToolError('"old_text" must not be empty.');
      if (oldText === newText) throw new ToolError('"old_text" and "new_text" are identical, so nothing would change.');
      const text = readText(abs, rel, LIMITS.maxFileReadBytes);
      let count = 0;
      let at = -1;
      for (let i = text.indexOf(oldText); i !== -1; i = text.indexOf(oldText, i + oldText.length)) {
        count++;
        if (count === 1) at = i;
      }
      if (count === 0) {
        // A small model often gets indentation or line endings slightly wrong. Rather than fail (a whole
        // extra round trip), accept ONE unambiguous match of whole lines that ignores them.
        const loose = looseLineMatch(text, oldText);
        if (loose.hits.length === 1) return writeLoose(abs, rel, text, loose, newText);
        if (loose.hits.length > 1) {
          throw new ToolError(`old_text occurs ${loose.hits.length} times in ${rel} (ignoring indentation). Include more surrounding text so it matches exactly once.`);
        }
        throw new ToolError(notFoundWithHint(rel, text, oldText));
      }
      if (count > 1) {
        throw new ToolError(`old_text occurs ${count} times in ${rel}. Include more surrounding text so it matches exactly once.`);
      }
      const result = text.slice(0, at) + newText + text.slice(at + oldText.length); // literal: no $ patterns
      if (Buffer.byteLength(result, 'utf8') > LIMITS.maxWriteBytes) throw new ToolError('The edited file would be larger than 200 KB.');
      fs.writeFileSync(abs, result, 'utf8');
      return ok(`Edited ${rel}.`, { file: rel });
    },

    delete_file(input) {
      const { abs, rel, segments } = guard(root, input.path);
      if (segments.length === 1 && LIMITS.undeletable.includes(segments[0].toLowerCase())) {
        throw new ToolError(`${rel} cannot be deleted: it is the app's entry point or its evolv.json.`);
      }
      let st;
      try {
        st = fs.statSync(abs);
      } catch {
        throw new ToolError(notFoundMessage(rel));
      }
      if (!st.isFile()) throw new ToolError(`${rel} is a folder; only files can be deleted.`);
      fs.unlinkSync(abs);
      return ok(`Deleted ${rel}.`, { file: rel });
    },

    finish(input) {
      const summary = typeof input.summary === 'string' ? input.summary.trim() : '';
      if (summary === '') throw new ToolError('"summary" must be one sentence describing the change.');
      if (summary.length > LIMITS.maxSummaryChars) throw new ToolError(`"summary" is too long (maximum ${LIMITS.maxSummaryChars} characters). Use one short sentence.`);
      return ok('Finished.', { finish: { summary } });
    },
  };

  return {
    definitions: DEFINITIONS,
    /**
     * Runs a tool. Never throws.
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
