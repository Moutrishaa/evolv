// Ask about a project, Phase 2: where the token is kept. Only on the supervisor side (state/), bound to ONE repository,
// readable only by this user, never in any answer, and really deleted when removed.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { inspect } from 'node:util';
import { execFileSync } from 'node:child_process';
import { RepoTokenStore } from '../../supervisor/models/repo-token-store.js';
import { makeTempDir } from '../../test-fixtures/helpers/helpers.js';

const TOKEN = 'github_pat_11ABCDEF0123456789_abcdefghijklmnopqrstuvwxyzABCDEFGHIJ0123456789abcdefgh';
const cleanups = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()();
});
const setup = () => {
  const tmp = makeTempDir('evolv-token-');
  cleanups.push(tmp.cleanup);
  const file = path.join(tmp.dir, 'state', 'repo-token.json');
  return { tmp, file, store: new RepoTokenStore({ file }) };
};

test('nothing is stored until a token is saved', () => {
  const { store, file } = setup();
  assert.equal(store.get('octocat', 'Hello-World'), null);
  assert.equal(store.info(), null);
  assert.equal(fs.existsSync(file), false);
});

test('a saved token is returned only for the repository it was saved for (names are case-insensitive)', () => {
  const { store } = setup();
  store.set('octocat', 'Hello-World', TOKEN);
  assert.equal(store.get('octocat', 'Hello-World'), TOKEN);
  assert.equal(store.get('OctoCat', 'hello-world'), TOKEN);
  assert.equal(store.get('octocat', 'Other'), null, 'not for another repository');
  assert.equal(store.get('someone', 'Hello-World'), null, 'not for another owner');
  assert.deepEqual(store.info(), { owner: 'octocat', repo: 'Hello-World' }, 'info never carries the token');
});

test('only one token: saving for another repository replaces it', () => {
  const { store } = setup();
  store.set('a', 'one', TOKEN);
  store.set('b', 'two', TOKEN.replace('11ABCDEF', '22ZZZZZZ'));
  assert.equal(store.get('a', 'one'), null);
  assert.ok(store.get('b', 'two'));
});

test('it survives a restart', () => {
  const { store, file } = setup();
  store.set('octocat', 'Hello-World', TOKEN);
  const again = new RepoTokenStore({ file });
  assert.equal(again.get('octocat', 'Hello-World'), TOKEN);
});

test('the token never shows up when the store is printed, logged or serialised', () => {
  const { store } = setup();
  store.set('octocat', 'Hello-World', TOKEN);
  for (const text of [JSON.stringify(store), String(store), inspect(store, { showHidden: true, depth: 6 }), JSON.stringify(Object.entries(store)), Object.getOwnPropertyNames(store).join(',')]) {
    assert.ok(!text.includes(TOKEN), 'the token leaked through the object');
  }
});

test('remove deletes the file for real (and its backup and temp files), and is safe to repeat', () => {
  const { store, file } = setup();
  store.set('octocat', 'Hello-World', TOKEN);
  assert.equal(store.remove(), true);
  assert.equal(fs.existsSync(file), false);
  assert.equal(store.get('octocat', 'Hello-World'), null);
  assert.equal(store.info(), null);
  assert.equal(store.remove(), false);
  const leftovers = fs.readdirSync(path.dirname(file));
  assert.deepEqual(leftovers, [], `nothing is left: ${leftovers.join(', ')}`);
});

test('replacing a token leaves no old copy behind (no .bak, no temp file)', () => {
  const { store, file } = setup();
  const old = TOKEN.replace('11ABCDEF', '33OLDOLDO');
  store.set('a', 'b', old);
  store.set('a', 'b', TOKEN);
  for (const name of fs.readdirSync(path.dirname(file))) assert.ok(!fs.readFileSync(path.join(path.dirname(file), name), 'utf8').includes(old), `old token found in ${name}`);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['repo-token.json']);
});

test('a damaged file is never trusted and never overwritten silently: no token, a problem is reported', () => {
  const { file } = setup();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{ not json');
  const store = new RepoTokenStore({ file });
  assert.equal(store.get('a', 'b'), null);
  assert.ok(store.problem);
  assert.ok(!store.problem.includes('not json'));
  assert.equal(store.remove(), true, 'it can still be removed');
  assert.equal(fs.existsSync(file), false);
});

test('a token that is not a fine-grained token is refused by the store too (defence in depth)', () => {
  const { store, file } = setup();
  for (const bad of ['ghp_' + 'a'.repeat(36), '', 'x', undefined, 5]) assert.throws(() => store.set('a', 'b', bad), /token/i);
  assert.equal(fs.existsSync(file), false);
});

test('the file is readable only by this user', () => {
  const { store, file } = setup();
  store.set('octocat', 'Hello-World', TOKEN);
  if (process.platform === 'win32') {
    const acl = execFileSync('icacls', [file], { encoding: 'utf8', windowsHide: true });
    assert.ok(acl.toLowerCase().includes(os.userInfo().username.toLowerCase()), `the owner has access:\n${acl}`);
    for (const who of ['Everyone', 'BUILTIN\\Users', 'Authenticated Users', 'NT AUTHORITY\\Authenticated Users']) {
      assert.ok(!acl.toLowerCase().includes(who.toLowerCase()), `${who} must not have access:\n${acl}`);
    }
    assert.ok(!/\(I\)/.test(acl), `no inherited permissions:\n${acl}`);
  } else {
    assert.equal(fs.statSync(file).mode & 0o077, 0, 'no group or other access');
  }
});

test('the temp file used while saving is restricted too (the token is never briefly world-readable)', () => {
  const { store, file } = setup();
  // The store restricts the temp file BEFORE writing the token into it. A save that cannot restrict it fails and stores nothing.
  const broken = new RepoTokenStore({ file, restrict: () => { throw new Error('cannot restrict'); } });
  assert.throws(() => broken.set('a', 'b', TOKEN), /could not be saved|restrict/i);
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual(fs.existsSync(path.dirname(file)) ? fs.readdirSync(path.dirname(file)) : [], [], 'no temp file with the token is left');
  store.set('a', 'b', TOKEN);
});
