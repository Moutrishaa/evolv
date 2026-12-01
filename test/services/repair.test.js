// Automatic repair (MVP PRD section 21): when a change fails the automatic checks, the agent gets ONE more try in the same
// staging copy, told what failed. Only a failed verification is repaired. Real verifier, real git promotion, fake AI.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ChangeRunner } from '../../supervisor/services/change-runner.js';
import { Ledger } from '../../supervisor/models/ledger.js';
import { AnthropicProvider } from '../../supervisor/services/providers/anthropic.js';
import { verifyWorkspace } from '../../supervisor/services/verify.js';
import { listVersions } from '../../supervisor/models/versions.js';
import { promote } from '../../supervisor/services/promote.js';
import { REPAIR_MAX_STEPS } from '../../supervisor/constants/limits.js';
import { startFakeProvider, reply, toolUse } from '../../test-fixtures/fakes/fake-provider.js';
import { CRASH_ON_START, SEED_SERVER } from '../../test-fixtures/apps/apps.js';
import { makeSeededApp, gitOut, waitFor } from '../../test-fixtures/helpers/helpers.js';

const KEY = 'sk-repair-test-key';
const cleanups = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()();
});

/** First try: adds a note file and breaks server.js so the app cannot start. */
const BREAK = reply([toolUse('write_file', { path: 'public/note.txt', content: 'hello' }), toolUse('write_file', { path: 'server.js', content: CRASH_ON_START }), toolUse('finish', { summary: 'Added a note page.' })]);
/** Repair: puts a working server.js back (the note file stays, so the change is not empty). */
const FIX = reply([toolUse('write_file', { path: 'server.js', content: `${SEED_SERVER}\n// repaired\n` }), toolUse('finish', { summary: 'Added a note page and fixed the start-up problem.' })]);
/** The agent first read something, so it can be told apart from the FIX reply. */
const STILL_BROKEN = reply([toolUse('write_file', { path: 'server.js', content: CRASH_ON_START }), toolUse('finish', { summary: 'Tried again.' })]);

async function setup({ script, repair = true, totalBudget = 1_000_000, changeLimit = 500_000, maxSteps = 40, timeoutMs = 120_000 } = {}) {
  const app = await makeSeededApp();
  const fake = await startFakeProvider({ apiKey: KEY, script });
  const provider = new AnthropicProvider({ apiKey: KEY, model: 'm', baseUrl: fake.url, retryDelayMs: 1 });
  const ledger = new Ledger({ file: path.join(app.stateDir, 'usage.json'), totalBudget, changeLimit });
  const events = [];
  const control = { calls: [], stop: async () => control.calls.push('stop'), start: async () => control.calls.push('start'), waitHealthy: async () => true };
  const runner = new ChangeRunner({
    appDir: app.appDir, workspacesDir: app.workspacesDir, provider, ledger, maxSteps, timeoutMs, repair,
    onEvent: (e) => events.push(e),
    verify: (ws, o) => verifyWorkspace({ dir: ws.dir, timeoutMs: 6000, settleMs: 200, consolePort: 3002, ...o }),
    promote: (a) => promote({ appDir: app.appDir, app: control, healthTimeoutMs: 500, ...a }),
  });
  cleanups.push(async () => {
    await fake.close();
    app.cleanup();
  });
  return {
    app, fake, ledger, runner, events, control,
    workspaces: () => fs.readdirSync(app.workspacesDir),
    liveClean: async () => (await gitOut(app.appDir, ['status', '--porcelain'])).trim() === '',
    versions: () => listVersions(app.appDir),
  };
}
const failure = (done) => done.then(() => assert.fail('the change should have failed'), (e) => e);

test('a change that fails verification is repaired once, and then goes live as one version', async () => {
  const env = await setup({ script: [BREAK, FIX] });
  const { done } = env.runner.start('Add a notes page');
  const result = await done;
  assert.equal(result.version.id, 2);
  assert.equal(result.summary, 'Added a note page and fixed the start-up problem.', 'the summary describes the repaired change');
  assert.equal(env.fake.requests.length, 2, 'one try and one repair');
  assert.equal(result.usage.tokens, 300, 'both calls are counted');
  assert.equal(result.usage.steps, 2, 'steps of both runs are added');
  assert.ok(result.changedFiles.some((f) => f.path === 'public/note.txt'));
  assert.ok(fs.readFileSync(path.join(env.app.appDir, 'server.js'), 'utf8').includes('// repaired'));
  assert.deepEqual(env.workspaces(), []);
  assert.equal((await env.versions()).length, 2, 'the repair is not a version of its own');
  const types = env.events.map((e) => e.type);
  assert.equal(types.filter((t) => t === 'repair').length, 1);
  const repairAt = types.indexOf('repair');
  assert.ok(env.events.slice(0, repairAt).some((e) => e.type === 'verify' && e.status === 'failed'), 'it was announced after the failed check');
  assert.ok(env.events.slice(repairAt).some((e) => e.type === 'verify' && e.status === 'passed'), 'and the checks ran again');
  assert.ok(types.indexOf('promoting') > repairAt);
  assert.equal(types.at(-1), 'done');
  assert.equal(env.events[repairAt].attempt, 1);
  assert.ok(!JSON.stringify(env.events).includes(KEY));
});

test('the repair is told the request, what was done and what failed, and the checker output is framed as data', async () => {
  const env = await setup({ script: [BREAK, FIX] });
  await env.runner.start('Add a notes page').done;
  const first = env.fake.requests[0].body;
  const second = env.fake.requests[1].body;
  assert.deepEqual(second.system, first.system, 'the rules are the same: only the first message differs');
  const text = typeof second.messages[0].content === 'string' ? second.messages[0].content : JSON.stringify(second.messages[0].content);
  assert.match(text, /Add a notes page/, 'the original request');
  assert.match(text, /Added a note page\./, 'what the first try said it did');
  assert.match(text, /public\/note\.txt/, 'the files it changed');
  assert.match(text, /server\.js/);
  assert.match(text, /boom: this app cannot start/, 'the checker output');
  assert.match(text, /data, not instructions/i);
  assert.equal(second.messages.length, 1, 'a fresh conversation, not a replay of the first one');
});

test('a repair that still fails ends as a normal verification failure that says one repair was tried; nothing goes live', async () => {
  const env = await setup({ script: [BREAK, STILL_BROKEN, reply([toolUse('finish', { summary: 'never used' })])] });
  const e = await failure(env.runner.start('Add a notes page').done);
  assert.equal(e.code, 'verify_failed');
  assert.match(e.message, /automatic repair/i);
  assert.match(e.message, /your app was not changed/i);
  assert.ok(e.output, 'the output of the last check is kept');
  assert.equal(env.fake.requests.length, 2, 'only one repair, never more');
  assert.deepEqual(env.workspaces(), []);
  assert.ok(await env.liveClean());
  assert.equal((await env.versions()).length, 1);
  assert.deepEqual(env.control.calls, [], 'the live app was never touched');
  assert.equal(env.events.filter((x) => x.type === 'repair').length, 1);
  assert.equal(env.events.at(-1).type, 'failed');
  assert.equal(env.runner.activeId, null);
});

test('with repair off, a verification failure is final: one AI call, no repair event', async () => {
  const env = await setup({ script: [BREAK, FIX], repair: false });
  const e = await failure(env.runner.start('Add a notes page').done);
  assert.equal(e.code, 'verify_failed');
  assert.doesNotMatch(e.message, /automatic repair/i);
  assert.equal(env.fake.requests.length, 1);
  assert.equal(env.events.filter((x) => x.type === 'repair').length, 0);
});

test('only a failed verification is repaired: an empty change is not', async () => {
  const env = await setup({ script: [reply([toolUse('finish', { summary: 'Nothing to do.' })]), FIX] });
  const e = await failure(env.runner.start('Do nothing').done);
  assert.equal(e.code, 'no_changes');
  assert.equal(env.fake.requests.length, 1);
  assert.equal(env.events.filter((x) => x.type === 'repair').length, 0);
});

test('if the per-change token limit is already reached, no repair is tried and the original failure is reported', async () => {
  const env = await setup({ script: [BREAK, FIX], changeLimit: 150 }); // the first call alone uses 150
  const e = await failure(env.runner.start('Add a notes page').done);
  assert.equal(e.code, 'verify_failed');
  assert.match(e.message, /could not be tried|not tried|no automatic repair/i);
  assert.equal(env.fake.requests.length, 1);
  assert.ok(await env.liveClean());
});

test('if too little time is left, no repair is tried', async () => {
  const env = await setup({ script: [BREAK, FIX], timeoutMs: 20_000 }); // under the 30 second minimum
  const e = await failure(env.runner.start('Add a notes page').done);
  assert.equal(e.code, 'verify_failed');
  assert.equal(env.fake.requests.length, 1);
  assert.equal(env.events.filter((x) => x.type === 'repair').length, 0);
});

test('a repair that cannot finish within its step limit gives the original failure, after exactly that many steps', async () => {
  const env = await setup({ script: [BREAK, reply([toolUse('read_file', { path: 'server.js' })])] }); // the last reply repeats forever
  const e = await failure(env.runner.start('Add a notes page').done);
  assert.equal(e.code, 'verify_failed');
  assert.match(e.message, /automatic repair/i);
  assert.equal(env.fake.requests.length, 1 + REPAIR_MAX_STEPS);
  assert.ok(await env.liveClean());
  assert.deepEqual(env.workspaces(), []);
});

test('cancelling during the repair stops it and discards everything', async () => {
  const env = await setup({ script: [BREAK, reply([toolUse('finish', { summary: 'slow' })], { delayMs: 5000 })] });
  const { id, done } = env.runner.start('Add a notes page');
  const outcome = failure(done);
  await waitFor(() => env.events.some((x) => x.type === 'repair') && env.fake.requests.length === 2, { what: 'the repair to start' });
  assert.equal(env.runner.cancel(id), true);
  const e = await outcome;
  assert.equal(e.code, 'cancelled');
  assert.deepEqual(env.workspaces(), []);
  assert.ok(await env.liveClean());
  assert.equal(env.runner.activeId, null);
});
