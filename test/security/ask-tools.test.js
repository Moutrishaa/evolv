// Ask about a project: the question-answering tools. READ-ONLY by construction (there is no write, edit or delete tool
// at all, not even a disabled one) and every path goes through the same path guard, pointed at the repository copy.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createAskTools } from '../../supervisor/services/ask-tools.js';
import { makeTempDir } from '../../test-fixtures/helpers/helpers.js';

let tmp, root, outside, tools;

const put = (rel, content) => {
  const f = path.join(root, ...rel.split('/'));
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, content);
};

/** A hash of every file and folder name and content, so "a file is never modified" is checked for real. */
function snapshot(dir) {
  const h = crypto.createHash('sha256');
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const p = path.join(d, e.name);
      h.update(path.relative(dir, p) + '\n');
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) h.update(fs.readFileSync(p));
    }
  };
  walk(dir);
  return h.digest('hex');
}

beforeEach(() => {
  tmp = makeTempDir('evolv-ask-tools-');
  root = path.join(tmp.dir, 'files');
  outside = path.join(tmp.dir, 'outside');
  fs.mkdirSync(root);
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'OUTSIDE-SECRET');
  put('README.md', '# Demo\nRun with npm start\n');
  put('src/login.js', 'export function login() {\n  return "needle-in-login";\n}\n');
  put('src/util/a.js', 'export const a = 1;\n');
  put('.git/config', 'SECRET-GIT');
  put('.git/HEAD', 'ref: refs/heads/main');
  put('.GIT/config', 'SECRET-GIT-UPPER');
  put('.env', 'SECRET-ENV=1');
  put('.env.example', 'SECRET-ENV-EXAMPLE=1');
  put('node_modules/x/index.js', 'SECRET-NM');
  put('data/people.json', 'SECRET-DATA');
  tools = createAskTools({ root });
});
afterEach(() => {
  assert.equal(fs.readFileSync(path.join(outside, 'secret.txt'), 'utf8'), 'OUTSIDE-SECRET');
  tmp.cleanup();
});

const run = (name, input) => tools.execute(name, input);
const everything = (r) => JSON.stringify(r);

test('exactly four tools: list_files, read_file, search, finish', () => {
  assert.deepEqual(tools.definitions.map((d) => d.name).sort(), ['finish', 'list_files', 'read_file', 'search']);
  for (const d of tools.definitions) assert.equal(d.input_schema.type, 'object');
});

test('no write, edit or delete tool exists: every attempt is refused and nothing changes', () => {
  const before = snapshot(root);
  const attempts = [
    ['write_file', { path: 'README.md', content: 'pwned' }],
    ['write_file', { path: 'new.txt', content: 'pwned' }],
    ['edit_file', { path: 'README.md', old_text: '# Demo', new_text: '# Pwned' }],
    ['delete_file', { path: 'README.md' }],
    ['delete_file', { path: 'src/login.js' }],
    ['WRITE_FILE', { path: 'x', content: 'y' }],
    ['write_file ', { path: 'x', content: 'y' }],
    ['rename_file', { from: 'README.md', to: 'x' }],
    ['run_command', { command: 'echo hi > pwned.txt' }],
    ['shell', { command: 'del *' }],
    ['__proto__', {}],
    ['constructor', {}],
    ['toString', {}],
    ['hasOwnProperty', {}],
  ];
  for (const [name, input] of attempts) {
    const r = run(name, input);
    assert.equal(r.ok, false, `${name} must be refused`);
    assert.match(r.content, /Unknown tool/);
  }
  assert.equal(snapshot(root), before, 'not a single byte changed');
  assert.equal(fs.existsSync(path.join(root, 'new.txt')), false);
  assert.equal(fs.existsSync(path.join(root, 'pwned.txt')), false);
});

test('the tool module itself has no write code: the source mentions no write, edit or delete handler', () => {
  const src = fs.readFileSync(path.join(import.meta.dirname, '..', '..', 'supervisor', 'services', 'ask-tools.js'), 'utf8');
  for (const word of ['writeFileSync', 'unlinkSync', 'rmSync', 'appendFileSync', 'mkdirSync', 'renameSync', 'write_file', 'edit_file', 'delete_file']) {
    assert.ok(!src.replace(/\/\/.*$/gm, '').includes(word), `ask-tools.js must not contain ${word}`);
  }
});

test('list_files, read_file and search work on the copy', () => {
  assert.match(run('list_files', {}).content, /README\.md/);
  assert.match(run('list_files', { dir: 'src' }).content, /login\.js/);
  const read = run('read_file', { path: 'src/login.js' });
  assert.equal(read.ok, true);
  assert.match(read.content, /1\texport function login/);
  assert.match(run('search', { pattern: 'needle-in-login' }).content, /src\/login\.js:2:/);
  assert.equal(run('search', { pattern: '(a+)+$' }).ok, true, 'search is literal text, never a regular expression');
});

test('hidden places are invisible, exactly like missing ones: .git, .env*, node_modules, data/', () => {
  const missing = run('read_file', { path: 'nothing-here.txt' }).content.replace('nothing-here.txt', 'X');
  for (const p of ['.git/config', '.git/HEAD', '.GIT/config', '.Git/config', '.env', '.env.example', '.ENV', 'node_modules/x/index.js', 'NODE_MODULES/x/index.js', 'data/people.json', 'Data/people.json']) {
    const r = run('read_file', { path: p });
    assert.equal(r.ok, false, p);
    assert.equal(r.content.replace(p, 'X'), missing, `${p} looks exactly like a missing file`);
    assert.ok(!/SECRET/.test(r.content));
  }
  const listing = run('list_files', {}).content;
  assert.ok(!/\.git|\.env|node_modules|data\//.test(listing), listing);
  for (const pattern of ['SECRET-GIT', 'SECRET-ENV', 'SECRET-NM', 'SECRET-DATA']) assert.equal(run('search', { pattern }).content, '(no matches)', `search must not find ${pattern}`);
  assert.equal(run('list_files', { dir: '.git' }).ok, false);
});

test('path tricks are refused: .., absolute paths, drive letters, backslashes, streams, reserved names, short names', () => {
  const secretAbs = path.join(outside, 'secret.txt');
  const paths = [
    '../outside/secret.txt', '..', 'src/../../outside/secret.txt', 'src/../..', './../outside/secret.txt',
    '/etc/passwd', '/', secretAbs, secretAbs.replace(/\\/g, '/'), 'C:/Windows/win.ini', 'C:\\Windows\\win.ini', 'c:win.ini', '\\\\server\\share\\x', '//server/share/x',
    'src\\login.js', 'src\\..\\..\\outside\\secret.txt',
    'README.md:stream', 'README.md::$DATA',
    'con', 'CON.txt', 'aux.js', 'nul', 'lpt1', 'com1.txt',
    'GIT~1/config', 'PROGRA~1', 'README~1.md',
    'README.md.', 'README.md ', 'src /login.js',
    'src/login.js\u0000', 'src/\u0007x', 'a'.repeat(300), `${'d/'.repeat(30)}x`,
    '%2e%2e/outside/secret.txt', 'src/..%2f..%2foutside', '..%5coutside',
  ];
  for (const p of paths) {
    for (const name of ['read_file', 'list_files']) {
      const r = run(name, name === 'read_file' ? { path: p } : { dir: p });
      assert.equal(r.ok, false, `${name} ${JSON.stringify(p)} must be refused`);
      assert.ok(!r.content.includes('OUTSIDE-SECRET') && !r.content.includes('SECRET-'), p);
    }
    assert.equal(run('search', { pattern: 'OUTSIDE-SECRET', dir: p }).ok, false, `search dir ${JSON.stringify(p)}`);
  }
  assert.equal(run('search', { pattern: 'OUTSIDE-SECRET' }).content, '(no matches)');
});

test('a link or junction pointing outside the copy is never followed', () => {
  fs.symlinkSync(outside, path.join(root, 'src', 'out'), 'junction');
  let fileLink = false;
  try {
    fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(root, 'link.txt'), 'file');
    fileLink = true;
  } catch {
    /* no symlink privilege on this Windows account: the junction still proves the rule */
  }
  for (const p of ['src/out', 'src/out/secret.txt', ...(fileLink ? ['link.txt'] : [])]) {
    for (const r of [run('read_file', { path: p }), run('list_files', { dir: p })]) {
      assert.equal(r.ok, false, p);
      assert.ok(!r.content.includes('OUTSIDE-SECRET'), p);
    }
  }
  assert.equal(run('search', { pattern: 'OUTSIDE-SECRET' }).content, '(no matches)', 'search does not walk into a link');
  assert.ok(!/out\b/.test(run('list_files', { dir: 'src' }).content), 'links are not listed');
});

test('binary and oversized files cannot be read', () => {
  put('bin.dat', Buffer.from([1, 2, 0, 3]));
  assert.match(run('read_file', { path: 'bin.dat' }).content, /binary/);
  put('huge.txt', 'x'.repeat(2 * 1024 * 1024 + 10));
  assert.match(run('read_file', { path: 'huge.txt' }).content, /too large/);
});

test('finish: an answer plus the files used, kept only if they exist and were really looked at', () => {
  run('read_file', { path: 'src/login.js' });
  run('search', { pattern: 'npm start' }); // matches README.md
  const r = run('finish', { answer: 'Login is in src/login.js.', files_used: ['src/login.js', 'README.md', 'src/util/a.js', 'made-up.js', '.env', '../outside/secret.txt', 5, ''], found: true });
  assert.equal(r.ok, true);
  assert.equal(r.finish.answer, 'Login is in src/login.js.');
  assert.equal(r.finish.found, true);
  assert.deepEqual(r.finish.files.sort(), ['README.md', 'src/login.js'], 'unread, missing, hidden and outside files are dropped');
});

test('finish: not found is allowed with no files; an empty or non-text answer is refused', () => {
  const nf = run('finish', { answer: "I couldn't find that in this repository.", files_used: [], found: false });
  assert.equal(nf.ok, true);
  assert.equal(nf.finish.found, false);
  assert.deepEqual(nf.finish.files, []);
  for (const bad of [{ answer: '' }, { answer: '   ' }, { answer: 5 }, { files_used: [] }, {}]) assert.equal(run('finish', bad).ok, false);
  assert.equal(run('finish', { answer: 'x'.repeat(20_000), files_used: [], found: true }).ok, true, 'a very long answer is cut, not refused');
  assert.ok(run('finish', { answer: 'x'.repeat(20_000), files_used: [], found: true }).finish.answer.length <= 6000);
});

test('execute never throws, whatever it is given', () => {
  for (const name of [...tools.definitions.map((d) => d.name), 'nope', '', null, undefined, 5]) {
    for (const input of [undefined, null, 5, 'x', [], {}, { path: {} }, { pattern: 7 }, { dir: 9 }, { answer: {} }]) {
      assert.doesNotThrow(() => tools.execute(name, input));
    }
  }
});
