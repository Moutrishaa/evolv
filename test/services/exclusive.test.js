// Undo, redo and restore must never overlap a running change, or each other (M-C2: one at a time).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ChangeRunner, ChangeError } from '../../supervisor/services/change-runner.js';

const makeRunner = () =>
  new ChangeRunner({
    appDir: 'unused', workspacesDir: 'unused',
    provider: { assertReady() {}, complete() { throw new Error('no AI call expected'); } },
    ledger: /** @type {any} */ ({ assertCanStartChange() {} }),
    maxSteps: 1, timeoutMs: 1000,
  });
const isBusy = (e) => e instanceof ChangeError && e.code === 'busy' && e.httpStatus === 409;

test('exclusive runs the work, returns its result and frees the runner', async () => {
  const r = makeRunner();
  assert.equal(await r.exclusive(async () => 42), 42);
  assert.equal(r.locked, false);
  assert.equal(await r.exclusive(async () => 'again'), 'again');
});

test('exclusive frees the runner even when the work throws', async () => {
  const r = makeRunner();
  await assert.rejects(r.exclusive(async () => { throw new Error('boom'); }), /boom/);
  assert.equal(r.locked, false);
  assert.equal(await r.exclusive(async () => 1), 1);
});

test('exclusive is refused while a change is running, and does not run the work', async () => {
  const r = makeRunner();
  r.activeId = 'running-change-id';
  let ran = false;
  await assert.rejects(r.exclusive(async () => { ran = true; }), isBusy);
  assert.equal(ran, false);
  assert.equal(r.activeId, 'running-change-id', 'the running change is untouched');
});

test('a new change is refused while an undo/redo/restore is running', async () => {
  const r = makeRunner();
  let release;
  const hold = new Promise((res) => (release = res));
  const op = r.exclusive(() => hold);
  assert.throws(() => r.start('make it blue'), isBusy);
  release();
  await op;
  assert.equal(r.locked, false);
});

test('two version operations at once: exactly one runs', async () => {
  const r = makeRunner();
  let release;
  const hold = new Promise((res) => (release = res));
  const first = r.exclusive(() => hold);
  await assert.rejects(r.exclusive(async () => 'second'), isBusy);
  release();
  await first;
});

test('the running-change status never shows a version operation as a cancellable change', async () => {
  const r = makeRunner();
  let release;
  const hold = new Promise((res) => (release = res));
  const op = r.exclusive(() => hold);
  assert.equal(r.activeId, null);
  assert.equal(r.cancel('anything'), false);
  release();
  await op;
});
