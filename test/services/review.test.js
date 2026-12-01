// Review mode (MVP PRD section 17): a verified change waits for the owner. The live app is never touched
// until Accept; Reject, Cancel and a timeout discard everything; the preview is always stopped first.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { ChangeRunner, ChangeError } from '../../supervisor/services/change-runner.js';
import { Ledger } from '../../supervisor/models/ledger.js';
import { AnthropicProvider } from '../../supervisor/services/providers/anthropic.js';
import { verifyWorkspace } from '../../supervisor/services/verify.js';
import { listVersions } from '../../supervisor/models/versions.js';
import { promote } from '../../supervisor/services/promote.js';
import { createPreview } from '../../supervisor/services/preview.js';
import { startFakeProvider, reply, toolUse } from '../../test-fixtures/fakes/fake-provider.js';
import { CRASH_ON_START } from '../../test-fixtures/apps/apps.js';
import { makeSeededApp, gitOut, getFreePort, request, waitFor, sleep } from '../../test-fixtures/helpers/helpers.js';

const KEY = 'sk-review-test-key';
const cleanups = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()();
});

const NAVY = [reply([toolUse('edit_file', { path: 'public/style.css', old_text: '#6366f1', new_text: '#000080' }), toolUse('finish', { summary: 'Made the page navy.' })])];

async function setup({ script = NAVY, healthy = true, reviewTimeoutMs = 60_000 } = {}) {
  const app = await makeSeededApp();
  const fake = await startFakeProvider({ apiKey: KEY, script });
  const provider = new AnthropicProvider({ apiKey: KEY, model: 'm', baseUrl: fake.url, retryDelayMs: 1 });
  const ledger = new Ledger({ file: path.join(app.stateDir, 'usage.json'), totalBudget: 1_000_000, changeLimit: 500_000 });
  const previewPort = await getFreePort();
  const preview = createPreview({ port: previewPort, timeoutMs: 5000 });
  const events = [];
  const control = { calls: [], stop: async () => control.calls.push('stop'), start: async () => control.calls.push('start'), waitHealthy: async () => healthy };
  const runner = new ChangeRunner({
    appDir: app.appDir, workspacesDir: app.workspacesDir, provider, ledger, maxSteps: 40, timeoutMs: 60_000,
    reviewMode: true, preview, previewPort, reviewTimeoutMs,
    onEvent: (e) => events.push({ ...e, _workspaces: fs.readdirSync(app.workspacesDir).length, _previewRunning: preview.running() }),
    verify: (ws, o) => verifyWorkspace({ dir: ws.dir, timeoutMs: 6000, settleMs: 200, consolePort: 3002, ...o }),
    promote: (a) => promote({ appDir: app.appDir, app: control, healthTimeoutMs: 500, ...a }),
  });
  cleanups.push(async () => {
    await runner.shutdown().catch(() => {});
    await preview.stop();
    await fake.close();
    app.cleanup();
  });
  const liveCss = () => fs.readFileSync(path.join(app.appDir, 'public', 'style.css'), 'utf8');
  const inReview = () => waitFor(() => runner.review, { what: 'the change to reach review' });
  const previewGet = (p = '/') => request(`http://127.0.0.1:${previewPort}${p}`);
  const workspaces = () => fs.readdirSync(app.workspacesDir);
  const portOpen = (p) => new Promise((resolve) => { const s = net.connect({ host: '127.0.0.1', port: p }); s.once('connect', () => (s.destroy(), resolve(true))); s.once('error', () => resolve(false)); });
  return { app, fake, ledger, runner, events, control, preview, previewPort, liveCss, inReview, previewGet, workspaces, portOpen, versions: () => listVersions(app.appDir) };
}
const isCode = (code, status) => (e) => e instanceof ChangeError && e.code === code && (status === undefined || e.httpStatus === status);
const notChanged = /not changed|unchanged|nothing was lost/i;

test('a verified change stops at review: the live app is untouched and the preview shows the new look', async () => {
  const env = await setup();
  const { id, done } = env.runner.start('Make it navy');
  const review = await env.inReview();

  assert.equal(env.runner.phase, 'review');
  assert.equal(env.runner.activeId, id, 'the runner stays busy while waiting');
  assert.equal(review.id, id);
  assert.equal(review.request, 'Make it navy');
  assert.equal(review.summary, 'Made the page navy.');
  assert.deepEqual(review.files, [{ path: 'public/style.css', status: 'modified' }]);
  assert.match(review.diff, /^\+.*#000080/m);
  assert.equal(review.truncated, false);
  assert.equal(review.previewUrl, `http://127.0.0.1:${env.previewPort}/`);
  assert.ok(Date.parse(review.expiresAt) > Date.now());

  assert.doesNotMatch(env.liveCss(), /#000080/, 'the live files are unchanged');
  assert.deepEqual(env.control.calls, [], 'the live app was never stopped or started');
  assert.equal((await env.versions()).length, 1);
  assert.equal(env.workspaces().length, 1, 'the staged copy is kept for the preview');
  assert.match((await env.previewGet('/style.css')).body, /#000080/, 'the preview serves the new version');

  const ev = env.events.find((e) => e.type === 'review');
  assert.ok(ev, 'a review event was sent');
  assert.equal(ev.summary, 'Made the page navy.');
  assert.deepEqual(ev.files, ['public/style.css']);
  assert.equal(JSON.stringify(ev).includes(env.app.root), false, 'no real paths in the event');
  assert.ok(!('diff' in ev), 'the event carries no file contents');

  await env.runner.reject();
  await done.catch(() => {});
});

test('nothing else can start while a change waits for review: not a change, not an undo', async () => {
  const env = await setup();
  const { done } = env.runner.start('Make it navy');
  await env.inReview();
  assert.throws(() => env.runner.start('another'), isCode('busy', 409));
  await assert.rejects(env.runner.exclusive(async () => 1), isCode('busy', 409));
  await env.runner.reject();
  await done.catch(() => {});
  assert.equal(await env.runner.exclusive(async () => 'free again'), 'free again');
});

test('Accept stops the preview, promotes the verified copy, and the change ends done', async () => {
  const env = await setup();
  const { id, done } = env.runner.start('Make it navy');
  await env.inReview();

  const result = await env.runner.accept();
  assert.equal(result.version.id, 2);
  assert.equal((await done).version.id, 2);
  assert.match(env.liveCss(), /#000080/, 'it is live now');
  assert.deepEqual(env.control.calls, ['stop', 'start']);
  assert.equal(env.preview.running(), false);
  assert.equal(await env.portOpen(env.previewPort), false, 'the preview port is free again');
  assert.deepEqual(env.workspaces(), []);
  assert.equal(env.runner.review, null);
  assert.equal(env.runner.activeId, null);
  const [v2] = await env.versions();
  assert.equal(v2.request, 'Make it navy');
  assert.equal(v2.summary, 'Made the page navy.');
  const types = env.events.map((e) => e.type);
  assert.ok(types.indexOf('review') < types.indexOf('promoting') && types.indexOf('promoting') < types.indexOf('done'), types.join(','));
  const last = env.events.at(-1);
  assert.equal(last.type, 'done');
  assert.equal(last._previewRunning, false, 'done is announced only after the preview is stopped');
  assert.equal(last._workspaces, 0);
  void id;
});

test('Reject discards the change: the app is unchanged, the preview and staged copy are gone, the tokens stay spent', async () => {
  const env = await setup();
  const { done } = env.runner.start('Make it navy');
  await env.inReview();
  assert.deepEqual(await env.runner.reject(), { rejected: true });

  const err = await done.catch((e) => e);
  assert.ok(isCode('rejected', 409)(err), String(err));
  assert.match(err.message, /rejected/i);
  assert.match(err.message, notChanged);
  assert.doesNotMatch(env.liveCss(), /#000080/);
  assert.deepEqual(env.control.calls, []);
  assert.equal((await env.versions()).length, 1);
  assert.equal(env.preview.running(), false);
  assert.equal(await env.portOpen(env.previewPort), false);
  assert.deepEqual(env.workspaces(), []);
  assert.equal(env.runner.review, null);
  assert.equal(env.runner.activeId, null);
  assert.ok(env.ledger.used() > 0, 'the AI work was real, so it is still counted');
  const failed = env.events.at(-1);
  assert.equal(failed.type, 'failed');
  assert.equal(failed.code, 'rejected');
  assert.equal(failed._previewRunning, false);
  assert.equal(failed._workspaces, 0);
});

test('Cancel during review discards it like a reject', async () => {
  const env = await setup();
  const { id, done } = env.runner.start('Make it navy');
  await env.inReview();
  assert.equal(env.runner.cancel(id), true);
  const err = await done.catch((e) => e);
  assert.ok(isCode('cancelled', 409)(err), String(err));
  assert.equal(env.preview.running(), false);
  assert.deepEqual(env.workspaces(), []);
  assert.doesNotMatch(env.liveCss(), /#000080/);
  assert.equal(env.runner.activeId, null);
});

test('a review that is not answered in time expires and is discarded', async () => {
  const env = await setup({ reviewTimeoutMs: 400 });
  const { done } = env.runner.start('Make it navy');
  await env.inReview();
  const err = await done.catch((e) => e);
  assert.ok(isCode('review_expired', 409)(err), String(err));
  assert.match(err.message, /not answered|timed out|too long|expired/i);
  assert.match(err.message, notChanged);
  assert.equal(env.preview.running(), false);
  assert.deepEqual(env.workspaces(), []);
  assert.equal(env.runner.activeId, null);
  assert.deepEqual(env.control.calls, []);
});

test('Accept and Reject with nothing waiting are 404, in every other phase too', async () => {
  const env = await setup();
  await assert.rejects(env.runner.accept(), isCode('not_found', 404));
  await assert.rejects(env.runner.reject(), isCode('not_found', 404));
  const { done } = env.runner.start('Make it navy');
  await assert.rejects(env.runner.accept(), isCode('not_found', 404), 'not while the AI is still working');
  await env.inReview();
  await env.runner.reject();
  await done.catch(() => {});
  await assert.rejects(env.runner.accept(), isCode('not_found', 404), 'not after it ended');
});

test('Accept pressed twice, or Accept and Reject together: exactly one wins', async () => {
  const env = await setup();
  const { done } = env.runner.start('Make it navy');
  await env.inReview();
  const [a, b] = await Promise.allSettled([env.runner.accept(), env.runner.accept()]);
  assert.deepEqual([a.status, b.status].sort(), ['fulfilled', 'rejected']);
  await done;
  assert.equal((await env.versions()).length, 2, 'only one version was made');

  const env2 = await setup();
  const run2 = env2.runner.start('Make it navy');
  await env2.inReview();
  const results = await Promise.allSettled([env2.runner.accept(), env2.runner.reject()]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  await run2.done.catch(() => {});
  const count = (await env2.versions()).length;
  assert.ok(count === 1 || count === 2);
  assert.equal(env2.runner.activeId, null);
});

test('if the live app moved on while the change waited, Accept is refused and nothing is lost', async () => {
  const env = await setup();
  const { done } = env.runner.start('Make it navy');
  await env.inReview();
  fs.writeFileSync(path.join(env.app.appDir, 'extra.txt'), 'x');
  await gitOut(env.app.appDir, ['add', '-A']);
  await gitOut(env.app.appDir, ['commit', '-q', '-m', 'someone else']);
  const err = await env.runner.accept().catch((e) => e);
  assert.ok(isCode('swap_failed', 500)(err), String(err));
  assert.match(err.message, /while this change was being prepared/i);
  assert.ok(isCode('swap_failed')(await done.catch((e) => e)));
  assert.equal(env.preview.running(), false);
  assert.deepEqual(env.workspaces(), []);
  assert.deepEqual(env.control.calls, []);
  assert.equal(env.runner.activeId, null);
});

test('if the accepted version does not start, it is rolled back exactly like a normal change', async () => {
  const env = await setup({ healthy: false });
  const { done } = env.runner.start('Make it navy');
  await env.inReview();
  const before = (await gitOut(env.app.appDir, ['rev-parse', 'HEAD'])).trim();
  const err = await env.runner.accept().catch((e) => e);
  assert.ok(isCode('swap_failed')(err), String(err));
  assert.equal(err.rolledBack, true);
  assert.equal((await gitOut(env.app.appDir, ['rev-parse', 'HEAD'])).trim(), before);
  assert.equal(env.runner.notice?.kind, 'rolled_back');
  await done.catch(() => {});
  assert.deepEqual(env.workspaces(), []);
});

test('if the preview cannot start, the change fails plainly and is discarded; the app is unchanged', async () => {
  const env = await setup();
  const blocker = http.createServer((req, res) => res.end('busy'));
  await new Promise((r) => blocker.listen(env.previewPort, '127.0.0.1', r));
  try {
    const { done } = env.runner.start('Make it navy');
    const err = await done.catch((e) => e);
    assert.ok(isCode('preview_failed', 500)(err), String(err));
    assert.match(err.message, /preview/i);
    assert.match(err.message, notChanged);
    assert.equal(env.runner.review, null);
    assert.deepEqual(env.workspaces(), []);
    assert.doesNotMatch(env.liveCss(), /#000080/);
    assert.equal(env.runner.activeId, null);
    assert.equal((await request(`http://127.0.0.1:${env.previewPort}/`)).body, 'busy', 'the other program was left alone');
  } finally {
    await new Promise((r) => blocker.close(r));
  }
});

test('a change that fails verification never reaches review and no preview is started', async () => {
  const env = await setup({ script: [reply([toolUse('write_file', { path: 'server.js', content: CRASH_ON_START }), toolUse('finish', { summary: 'Broke it.' })])] });
  const { done } = env.runner.start('Break it');
  const err = await done.catch((e) => e);
  assert.ok(isCode('verify_failed', 422)(err), String(err));
  assert.equal(env.events.some((e) => e.type === 'review'), false);
  assert.equal(env.events.some((e) => e._previewRunning), false, 'a preview was never running');
  assert.equal(env.runner.review, null);
});

test('shutdown while a change waits for review stops the preview and discards the copy', async () => {
  const env = await setup();
  const { done } = env.runner.start('Make it navy');
  await env.inReview();
  await env.runner.shutdown();
  assert.ok(isCode('cancelled')(await done.catch((e) => e)));
  assert.equal(env.preview.running(), false);
  assert.deepEqual(env.workspaces(), []);
  await env.runner.shutdown(); // safe to repeat, and when idle
});

test('a successful change after a rejected one works normally, and a rollback notice is cleared by it', async () => {
  const env = await setup({ script: [...NAVY, ...NAVY] });
  const first = env.runner.start('Make it navy');
  await env.inReview();
  await env.runner.reject();
  await first.done.catch(() => {});
  env.fake.setScript(() => NAVY[0]);
  const second = env.runner.start('Make it navy again');
  await env.inReview();
  await env.runner.accept();
  assert.equal((await second.done).version.id, 2);
  assert.equal(env.runner.notice, null);
});

test('review mode off: the runner promotes straight after verification, with no review and no preview', async () => {
  const app = await makeSeededApp();
  const fake = await startFakeProvider({ apiKey: KEY, script: NAVY });
  const provider = new AnthropicProvider({ apiKey: KEY, model: 'm', baseUrl: fake.url, retryDelayMs: 1 });
  const ledger = new Ledger({ file: path.join(app.stateDir, 'usage.json'), totalBudget: 1_000_000, changeLimit: 500_000 });
  const control = { stop: async () => {}, start: async () => {}, waitHealthy: async () => true };
  const events = [];
  const runner = new ChangeRunner({
    appDir: app.appDir, workspacesDir: app.workspacesDir, provider, ledger, maxSteps: 40, timeoutMs: 60_000,
    reviewMode: false, onEvent: (e) => events.push(e.type),
    verify: (ws, o) => verifyWorkspace({ dir: ws.dir, timeoutMs: 6000, settleMs: 200, consolePort: 3002, ...o }),
    promote: (a) => promote({ appDir: app.appDir, app: control, healthTimeoutMs: 500, ...a }),
  });
  try {
    const { done } = runner.start('Make it navy');
    assert.equal((await done).version.id, 2);
    assert.ok(!events.includes('review'));
    assert.equal(runner.review, null);
  } finally {
    await fake.close();
    app.cleanup();
  }
});

test('review mode on without a preview is refused at construction, not at the first change', () => {
  assert.throws(
    () => new ChangeRunner({ appDir: 'x', workspacesDir: 'y', provider: /** @type {any} */ ({}), ledger: /** @type {any} */ ({}), maxSteps: 1, timeoutMs: 1, reviewMode: true }),
    /preview/i,
  );
  void sleep;
});
