// B4: putting an undo, redo or restore live. It must go through the same verification and the
// same swap and automatic rollback as a normal change (M-V4, M-R3), and must never lose data/.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { listVersions, planOperation, buildCommitMessage } from '../../supervisor/models/versions.js';
import { applyVersion } from '../../supervisor/services/promote.js';
import { AppProcess } from '../../supervisor/models/app-process.js';
import { createAppControl } from '../../supervisor/services/verify.js';
import { POISON_SERVER, SEED_SERVER } from '../../test-fixtures/apps/apps.js';
import { makeSeededApp, gitOut, getFreePort, request, waitFor } from '../../test-fixtures/helpers/helpers.js';

let app, proc, control, port;

beforeEach(async () => {
  app = await makeSeededApp();
  proc = null;
});
afterEach(async () => {
  if (proc) await proc.stop();
  app.cleanup();
});

const head = async () => (await gitOut(app.appDir, ['rev-parse', 'HEAD'])).trim();
const read = (f) => fs.readFileSync(path.join(app.appDir, f), 'utf8');

async function addChange(file, content, summary) {
  fs.writeFileSync(path.join(app.appDir, file), content);
  await gitOut(app.appDir, ['add', '-A']);
  await gitOut(app.appDir, ['commit', '-q', '-m', buildCommitMessage({ request: summary, summary, files: [{ path: file, status: 'modified' }], tokens: 5 })]);
}

/** A real live app (real sandboxed process) on the seeded repo. */
async function goLive() {
  port = await getFreePort();
  proc = new AppProcess({ appDir: app.appDir, dataDir: path.join(app.appDir, 'data'), port });
  proc.start();
  control = createAppControl({ proc, port });
  assert.equal(await control.waitHealthy(8000), true, 'the live app must start first');
}

const passes = async () => ({ ok: true, checks: [], output: '', message: '' });
const apply = async (op, id, over = {}) =>
  applyVersion({ appDir: app.appDir, workspacesDir: app.workspacesDir, plan: await planOperation(app.appDir, op, id), verify: passes, app: control, healthTimeoutMs: 6000, ...over });
const stubApp = (calls, healthy = true) => ({ stop: async () => calls.push('stop'), start: async () => calls.push('start'), waitHealthy: async () => (calls.push('wait'), healthy) });
const workspaces = () => (fs.existsSync(app.workspacesDir) ? fs.readdirSync(app.workspacesDir) : []);

test('undo goes live: a new version, the old code running, data/ untouched', async () => {
  await addChange('public/style.css', 'body{background:navy}', 'Made it navy.');
  await goLive();
  fs.writeFileSync(path.join(app.appDir, 'data', 'keep.txt'), 'user data');
  const pid1 = proc.status().pid;

  const version = await apply('undo');

  assert.equal(version.id, 3);
  assert.equal(version.kind, 'undo');
  assert.doesNotMatch(read('public/style.css'), /navy/);
  assert.notEqual(proc.status().pid, pid1, 'the app was restarted onto the older code');
  assert.doesNotMatch((await request(`http://127.0.0.1:${port}/style.css`)).body, /navy/, 'the running app serves the old look');
  assert.equal(read('data/keep.txt'), 'user data');
  assert.equal((await gitOut(app.appDir, ['status', '--porcelain'])).trim(), '');
  assert.deepEqual((await listVersions(app.appDir)).map((v) => v.id), [3, 2, 1]);
  assert.deepEqual(workspaces(), [], 'the verification workspace was discarded');
});

test('redo goes live the same way', async () => {
  await addChange('public/style.css', 'body{background:navy}', 'Made it navy.');
  await goLive();
  await apply('undo');
  const version = await apply('redo');
  assert.equal(version.id, 4);
  assert.equal(version.kind, 'redo');
  assert.match((await request(`http://127.0.0.1:${port}/style.css`)).body, /navy/);
});

test('the verifier is given a workspace holding the TARGET version, before anything is touched, and it is discarded afterwards', async () => {
  await addChange('public/style.css', 'body{background:navy}', 'Made it navy.');
  const calls = [];
  let seenCss = null;
  let seenDir = null;
  let headDuringVerify = null;
  const before = await head();
  const verify = async (ws) => {
    seenDir = ws.dir;
    seenCss = fs.readFileSync(path.join(ws.dir, 'public', 'style.css'), 'utf8');
    headDuringVerify = await head();
    calls.push('verify');
    return passes();
  };
  await applyVersion({ appDir: app.appDir, workspacesDir: app.workspacesDir, plan: await planOperation(app.appDir, 'undo'), verify, app: stubApp(calls) });
  assert.doesNotMatch(seenCss, /navy/, 'the verifier saw the older version');
  assert.equal(headDuringVerify, before, 'the live branch had not moved yet');
  assert.deepEqual(calls, ['verify', 'stop', 'start', 'wait'], 'verify first, then the swap');
  assert.equal(fs.existsSync(seenDir), false, 'the workspace is gone');
  assert.deepEqual(workspaces(), []);
});

test('a target that fails verification is refused and the live app is not touched at all', async () => {
  await addChange('public/style.css', 'body{background:navy}', 'Made it navy.');
  const calls = [];
  const before = await head();
  const verify = async () => ({ ok: false, checks: [{ name: 'start', ok: false, detail: 'did not start' }], output: 'boom output', message: 'The app stopped right after it started.' });
  const err = await applyVersion({ appDir: app.appDir, workspacesDir: app.workspacesDir, plan: await planOperation(app.appDir, 'undo'), verify, app: stubApp(calls) }).catch((e) => e);
  assert.equal(err.code, 'verify_failed');
  assert.match(err.message, /did not pass the automatic checks/i);
  assert.match(err.message, /your app was not changed/i);
  assert.match(err.message, /stopped right after it started/);
  assert.equal(err.output, 'boom output');
  assert.equal(err.checks[0].name, 'start');
  assert.deepEqual(calls, [], 'the live app was never stopped or started');
  assert.equal(await head(), before);
  assert.deepEqual((await listVersions(app.appDir)).map((v) => v.id), [2, 1]);
  assert.deepEqual(workspaces(), []);
});

test('a cancelled or crashing verifier leaves the live app alone and still cleans up', async () => {
  await addChange('public/style.css', 'body{background:navy}', 'Made it navy.');
  const calls = [];
  const before = await head();
  const verify = async () => {
    throw new Error('verifier exploded');
  };
  await assert.rejects(applyVersion({ appDir: app.appDir, workspacesDir: app.workspacesDir, plan: await planOperation(app.appDir, 'undo'), verify, app: stubApp(calls) }), /verifier exploded/);
  assert.deepEqual(calls, []);
  assert.equal(await head(), before);
  assert.deepEqual(workspaces(), []);
});

test('live files edited outside Evolv are refused before anything is verified, stopped or lost', async () => {
  await addChange('public/style.css', 'body{background:navy}', 'Made it navy.');
  const calls = [];
  fs.appendFileSync(path.join(app.appDir, 'server.js'), '\n// edited by hand\n');
  const before = await head();
  const verify = async () => {
    calls.push('verify');
    return passes();
  };
  const err = await applyVersion({ appDir: app.appDir, workspacesDir: app.workspacesDir, plan: await planOperation(app.appDir, 'undo'), verify, app: stubApp(calls) }).catch((e) => e);
  assert.equal(err.code, 'swap_failed');
  assert.match(err.message, /outside Evolv/i);
  assert.equal(err.rolledBack, false);
  assert.deepEqual(calls, []);
  assert.match(read('server.js'), /edited by hand/, 'the hand edit survives');
  assert.equal(await head(), before);
});

test('a restored version that will not start on the live data is rolled back automatically', async () => {
  // v1 seed, v2 = a server that exits if data/poison.txt exists, v3 = the good server again.
  await addChange('server.js', POISON_SERVER, 'Added a data check.');
  await addChange('server.js', SEED_SERVER, 'Removed the data check.');
  await goLive();
  fs.writeFileSync(path.join(app.appDir, 'data', 'poison.txt'), 'live data version 2 cannot handle');
  fs.writeFileSync(path.join(app.appDir, 'data', 'keep.txt'), 'user data');
  const before = await head();

  // Verification uses an empty data/, so version 2 passes there. The live data makes it crash.
  const err = await apply('restore', 2, { healthTimeoutMs: 15000 }).catch((e) => e);

  assert.equal(err.code, 'swap_failed');
  assert.equal(err.rolledBack, true);
  assert.equal(err.restoredHealthy, true);
  assert.match(err.message, /previous version/i);
  assert.match(err.message, /nothing was lost/i);
  assert.equal(await head(), before, 'the branch is back on the version that was live');
  assert.deepEqual((await listVersions(app.appDir)).map((v) => v.id), [3, 2, 1], 'the failed restore never appears in History');
  await waitFor(async () => (await request(`http://127.0.0.1:${port}/health`)).status === 200, { timeout: 8000, what: 'old version serving again' });
  assert.equal(read('data/keep.txt'), 'user data');
  assert.ok(fs.existsSync(path.join(app.appDir, 'data', 'poison.txt')));
  assert.equal((await gitOut(app.appDir, ['status', '--porcelain'])).trim(), '');
});

test('a successful apply never rolls back and uses the control in the right order', async () => {
  await addChange('a.txt', 'A', 'Added A.');
  const calls = [];
  const v = await applyVersion({ appDir: app.appDir, workspacesDir: app.workspacesDir, plan: await planOperation(app.appDir, 'undo'), verify: passes, app: stubApp(calls), healthTimeoutMs: 200 });
  assert.equal(v.id, 3);
  assert.deepEqual(calls, ['stop', 'start', 'wait']);
});

test('if the restored version cannot be confirmed healthy either, it says so and points to the recovery console', async () => {
  await addChange('a.txt', 'A', 'Added A.');
  const calls = [];
  const before = await head();
  const err = await applyVersion({ appDir: app.appDir, workspacesDir: app.workspacesDir, plan: await planOperation(app.appDir, 'undo'), verify: passes, app: stubApp(calls, false), healthTimeoutMs: 200 }).catch((e) => e);
  assert.equal(err.code, 'swap_failed');
  assert.equal(err.rolledBack, true);
  assert.equal(err.restoredHealthy, false);
  assert.match(err.message, /recovery console/i);
  assert.equal(await head(), before);
  assert.deepEqual(calls, ['stop', 'start', 'wait', 'stop', 'start', 'wait']);
});
