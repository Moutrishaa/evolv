// B4: undo, redo, restore and diff. This file covers planning and the commit (the version store).
// Going live (verify, swap, rollback) is covered in test/services/promote.test.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { planOperation, createVersionCommit, diffVersion, listVersions, buildCommitMessage, VersionError } from '../../supervisor/models/versions.js';
import { makeSeededApp, gitOut } from '../../test-fixtures/helpers/helpers.js';

/** A normal change: edits one file and commits it with the same message format promote uses. */
async function addChange(appDir, file, content, summary) {
  fs.writeFileSync(path.join(appDir, file), content);
  await gitOut(appDir, ['add', '-A']);
  const message = buildCommitMessage({ request: `Please: ${summary}`, summary, files: [{ path: file, status: 'modified' }], tokens: 10 });
  await gitOut(appDir, ['commit', '-q', '-m', message]);
}

/** What promote does for an undo, redo or restore: plan, commit the old tree as a new version, move the branch. */
async function doOp(appDir, op, id) {
  const plan = await planOperation(appDir, op, id);
  const hash = await createVersionCommit(appDir, plan);
  await gitOut(appDir, ['merge', '--ff-only', '--quiet', hash]);
  return (await listVersions(appDir))[0];
}

const read = (appDir, f) => fs.readFileSync(path.join(appDir, f), 'utf8');
const has = (appDir, f) => fs.existsSync(path.join(appDir, f));
const refused = (code) => (e) => e instanceof VersionError && e.code === code && e.expose === true && e.httpStatus === 409;

/** Runs a test body against a fresh seeded app repo and always cleans up. */
const withApp = (name, body) =>
  test(name, async () => {
    const app = await makeSeededApp();
    try {
      await body(app.appDir);
    } finally {
      app.cleanup();
    }
  });

// ---------- undo ----------
withApp('undo removes the last change by adding a new version equal to the one before it', async (dir) => {
  const seedCss = read(dir, 'public/style.css');
  await addChange(dir, 'public/style.css', 'body{background:navy}', 'Made it navy.');
  const v = await doOp(dir, 'undo');
  assert.equal(v.id, 3, 'undo is a NEW version; history is never rewritten');
  assert.equal(v.kind, 'undo');
  assert.equal(v.source, 1, 'it has the content of version 1');
  assert.match(v.summary, /undid version 2/i);
  assert.match(v.summary, /made it navy/i);
  assert.equal(v.tokens, 0);
  assert.equal(read(dir, 'public/style.css'), seedCss);
  assert.deepEqual((await listVersions(dir)).map((x) => x.id), [3, 2, 1]);
  assert.deepEqual(v.files, [{ path: 'public/style.css', status: 'modified' }]);
  assert.equal((await gitOut(dir, ['status', '--porcelain'])).trim(), '');
});

withApp('undo on the first version is refused and changes nothing', async (dir) => {
  const before = (await gitOut(dir, ['rev-parse', 'HEAD'])).trim();
  await assert.rejects(planOperation(dir, 'undo'), refused('no_undo'));
  assert.equal((await gitOut(dir, ['rev-parse', 'HEAD'])).trim(), before);
});

withApp('undo twice in a row goes back two changes, not back and forth', async (dir) => {
  await addChange(dir, 'a.txt', 'A', 'Added A.');
  await addChange(dir, 'b.txt', 'B', 'Added B.');
  await doOp(dir, 'undo'); // removes B
  assert.ok(has(dir, 'a.txt') && !has(dir, 'b.txt'));
  await doOp(dir, 'undo'); // removes A
  assert.ok(!has(dir, 'a.txt') && !has(dir, 'b.txt'));
  await assert.rejects(planOperation(dir, 'undo'), refused('no_undo'), 'back at the first version');
  assert.equal((await listVersions(dir)).length, 5, 'two changes, then two undos, all kept');
});

withApp('undo after a redo still removes that change', async (dir) => {
  await addChange(dir, 'a.txt', 'A', 'Added A.');
  await doOp(dir, 'undo');
  await doOp(dir, 'redo');
  await doOp(dir, 'undo');
  assert.ok(!has(dir, 'a.txt'));
  await assert.rejects(planOperation(dir, 'undo'), refused('no_undo'));
});

// ---------- redo ----------
withApp('redo re-applies the change that was just undone, as a new version', async (dir) => {
  await addChange(dir, 'a.txt', 'A', 'Added A.');
  await doOp(dir, 'undo');
  assert.ok(!has(dir, 'a.txt'));
  const v = await doOp(dir, 'redo');
  assert.equal(v.id, 4);
  assert.equal(v.kind, 'redo');
  assert.equal(v.source, 2);
  assert.match(v.summary, /redid version 2/i);
  assert.equal(read(dir, 'a.txt'), 'A');
  await assert.rejects(planOperation(dir, 'redo'), refused('no_redo'), 'nothing more to redo');
});

withApp('redo needs an undo first, and any new change clears it', async (dir) => {
  await addChange(dir, 'a.txt', 'A', 'Added A.');
  await assert.rejects(planOperation(dir, 'redo'), refused('no_redo'), 'no undo yet');
  await doOp(dir, 'undo');
  await addChange(dir, 'c.txt', 'C', 'Added C.');
  await assert.rejects(planOperation(dir, 'redo'), refused('no_redo'), 'a new change ends the redo chain');
});

withApp('two undos can be redone one at a time, in order', async (dir) => {
  await addChange(dir, 'a.txt', 'A', 'Added A.');
  await addChange(dir, 'b.txt', 'B', 'Added B.');
  await doOp(dir, 'undo');
  await doOp(dir, 'undo');
  await doOp(dir, 'redo');
  assert.ok(has(dir, 'a.txt') && !has(dir, 'b.txt'), 'A comes back first');
  await doOp(dir, 'redo');
  assert.ok(has(dir, 'a.txt') && has(dir, 'b.txt'), 'then B');
  await assert.rejects(planOperation(dir, 'redo'), refused('no_redo'));
});

// ---------- restore ----------
withApp('restore makes a new version equal to any earlier one', async (dir) => {
  await addChange(dir, 'a.txt', 'A', 'Added A.');
  await addChange(dir, 'b.txt', 'B', 'Added B.');
  const v = await doOp(dir, 'restore', 2);
  assert.equal(v.id, 4);
  assert.equal(v.kind, 'restore');
  assert.equal(v.source, 2);
  assert.match(v.summary, /restored version 2/i);
  assert.ok(has(dir, 'a.txt') && !has(dir, 'b.txt'));
  await assert.rejects(planOperation(dir, 'redo'), refused('no_redo'), 'restore starts no redo chain');
});

withApp('restore of an undo version restores the content that version has', async (dir) => {
  await addChange(dir, 'a.txt', 'A', 'Added A.');
  await doOp(dir, 'undo'); // version 3 has version 1's content
  await addChange(dir, 'z.txt', 'Z', 'Added Z.');
  const v = await doOp(dir, 'restore', 3);
  assert.equal(v.source, 1, 'the content origin is a real version, never another copy');
  assert.ok(!has(dir, 'a.txt') && !has(dir, 'z.txt'));
});

withApp('restore refuses the current version and versions that do not exist', async (dir) => {
  await addChange(dir, 'a.txt', 'A', 'Added A.');
  await assert.rejects(planOperation(dir, 'restore', 2), refused('already_current'));
  await assert.rejects(planOperation(dir, 'restore', 9), (e) => e.code === 'not_found' && e.httpStatus === 404);
  for (const bad of [0, -1, 1.5, '2', NaN, null, undefined, '1; echo hi']) {
    await assert.rejects(planOperation(dir, 'restore', bad), (e) => e instanceof VersionError && e.code === 'not_found', `restore ${String(bad)}`);
  }
});

withApp('an operation it does not know is refused', async (dir) => {
  await assert.rejects(planOperation(dir, 'reset'), (e) => e instanceof VersionError);
  await assert.rejects(planOperation(dir, '--help'), (e) => e instanceof VersionError);
});

withApp('making the commit changes no live file and not data/; only moving the branch does', async (dir) => {
  await addChange(dir, 'a.txt', 'A', 'Added A.');
  fs.writeFileSync(path.join(dir, 'data', 'keep.txt'), 'user data');
  const head = (await gitOut(dir, ['rev-parse', 'HEAD'])).trim();
  const plan = await planOperation(dir, 'undo');
  const hash = await createVersionCommit(dir, plan);
  assert.notEqual(hash, head);
  assert.equal((await gitOut(dir, ['rev-parse', 'HEAD'])).trim(), head, 'the branch has not moved');
  assert.ok(has(dir, 'a.txt'), 'the live files are unchanged');
  assert.equal(read(dir, 'data/keep.txt'), 'user data');
  assert.equal((await gitOut(dir, ['rev-parse', `${hash}^`])).trim(), head, 'it sits directly on the current version, so a fast-forward works');
});

withApp('forged undo/redo metadata in a commit message is ignored, never trusted', async (dir) => {
  const message = (extra) => `Looks fine\n\nEvolv-Meta: ${JSON.stringify({ request: 'r', summary: 's', files: [], tokens: 0, ...extra })}\n`;
  const cases = [
    { kind: 'nuke' },
    { kind: 'undo', source: 'x' },
    { kind: 'undo', source: -3 },
    { kind: 'undo', source: 1.5 },
    { kind: 'undo', source: 1, redo: ['x'] },
    { kind: 'undo', source: 1, redo: new Array(5000).fill(1) },
  ];
  for (const extra of cases) {
    fs.writeFileSync(path.join(dir, 'f.txt'), JSON.stringify(extra).slice(0, 80));
    await gitOut(dir, ['add', '-A']);
    await gitOut(dir, ['commit', '-q', '-m', message(extra)]);
    const [v] = await listVersions(dir);
    const label = JSON.stringify(extra).slice(0, 80);
    assert.ok(v.kind === undefined || ['undo', 'redo', 'restore'].includes(v.kind), label);
    assert.ok(v.source === undefined || (Number.isInteger(v.source) && v.source > 0), label);
    assert.ok(v.redo === undefined || (Array.isArray(v.redo) && v.redo.length <= 1000 && v.redo.every((n) => Number.isInteger(n) && n > 0)), label);
    if (extra.kind === 'nuke') assert.equal(v.kind, undefined);
    if (extra.source === 'x') assert.equal(v.source, undefined);
  }
});

// ---------- diff ----------
withApp('diff of a version shows what that version changed', async (dir) => {
  await addChange(dir, 'a.txt', 'hello A', 'Added A.');
  const d = await diffVersion(dir, 2);
  assert.equal(d.id, 2);
  assert.match(d.diff, /^diff --git a\/a\.txt b\/a\.txt/m);
  assert.match(d.diff, /\+hello A/);
  assert.deepEqual(d.files, [{ path: 'a.txt', status: 'added' }]);
  assert.equal(d.truncated, false);
  assert.ok(!/\u001b/.test(d.diff), 'no colour codes');
});

withApp('diff of version 1 shows the whole seed as added, and an undo diff shows the removal', async (dir) => {
  const first = await diffVersion(dir, 1);
  assert.ok(first.files.length > 0 && first.files.every((f) => f.status === 'added'));
  assert.ok(first.files.some((f) => f.path === 'server.js'));
  await addChange(dir, 'a.txt', 'A', 'Added A.');
  await doOp(dir, 'undo');
  assert.deepEqual((await diffVersion(dir, 3)).files, [{ path: 'a.txt', status: 'deleted' }]);
});

withApp('diff refuses unknown or malformed ids, and caps a huge diff', async (dir) => {
  for (const bad of [0, 7, -1, 1.5, '1', NaN, '1 --output=x', null, undefined]) {
    await assert.rejects(diffVersion(dir, bad), (e) => e instanceof VersionError && e.code === 'not_found', String(bad));
  }
  await addChange(dir, 'big.txt', 'x'.repeat(600 * 1024), 'Added a big file.');
  const d = await diffVersion(dir, 2);
  assert.equal(d.truncated, true);
  assert.ok(d.diff.length <= 210 * 1024);
  assert.deepEqual(d.files, [{ path: 'big.txt', status: 'added' }], 'the file list is complete even when the text is cut');
});
