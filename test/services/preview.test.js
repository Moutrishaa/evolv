// The preview: a staged copy kept running, in the SAME sandbox as the live app, on the fixed loopback
// port, with a fresh empty data/, so the owner can look at a change before it goes live.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import http from 'node:http';
import { createPreview, previewUrl } from '../../supervisor/services/preview.js';
import { createWorkspace } from '../../supervisor/models/workspace.js';
import { newChangeId } from '../../supervisor/services/change-runner.js';
import { CRASH_ON_START, NEVER_LISTENS } from '../../test-fixtures/apps/apps.js';
import { makeSeededApp, getFreePort, request, waitFor } from '../../test-fixtures/helpers/helpers.js';

let app, ws, preview, port;

beforeEach(async () => {
  app = await makeSeededApp();
  ws = await createWorkspace({ appDir: app.appDir, workspacesDir: app.workspacesDir, id: newChangeId() });
  port = await getFreePort();
  preview = createPreview({ port, timeoutMs: 5000 });
});
afterEach(async () => {
  await preview.stop();
  await ws.discard().catch(() => {});
  app.cleanup();
});

const writeServer = (code) => fs.writeFileSync(path.join(ws.dir, 'server.js'), code);
const canConnect = (p) =>
  new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port: p });
    s.once('connect', () => (s.destroy(), resolve(true)));
    s.once('error', () => resolve(false));
  });

test('start serves the staged copy on the fixed port and reports it', async () => {
  fs.writeFileSync(path.join(ws.dir, 'public', 'style.css'), 'body{background:#000080}');
  const info = await preview.start(ws.dir);
  assert.equal(info.port, port);
  assert.equal(preview.running(), true);
  assert.match((await request(`http://127.0.0.1:${port}/style.css`)).body, /#000080/);
  assert.equal((await request(`http://127.0.0.1:${port}/health`)).status, 200);
  const home = await request(`http://127.0.0.1:${port}/`);
  assert.equal(home.status, 200);
  assert.match(home.body, /<a[^>]+href="\/_evolv"/, 'it is the staged home page');
});

test('previewUrl is always an http://127.0.0.1:<port>/ address', () => {
  assert.equal(previewUrl(3003), 'http://127.0.0.1:3003/');
  assert.match(previewUrl(65535), /^http:\/\/127\.0\.0\.1:\d{1,5}\/$/);
});

test('the preview gets a fresh, empty data/: nothing a stale copy left, nothing real', async () => {
  fs.mkdirSync(path.join(ws.dir, 'data'), { recursive: true });
  fs.writeFileSync(path.join(ws.dir, 'data', 'old.json'), '{"secret":"stale"}');
  await preview.start(ws.dir);
  assert.deepEqual(fs.readdirSync(path.join(ws.dir, 'data')), [], 'data/ started empty');
  assert.ok(!fs.existsSync(path.join(app.appDir, 'data', 'old.json')));
});

test('it runs in the same sandbox as the live app: it cannot read outside its own folder', async () => {
  fs.writeFileSync(path.join(app.workspacesDir, 'canary.txt'), 'SECRET-CANARY');
  writeServer(`import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
http.createServer((req, res) => {
  if (req.url === '/health') return res.end('ok');
  let out;
  try { out = 'READ:' + fs.readFileSync(path.join(process.cwd(), '..', 'canary.txt'), 'utf8'); } catch (e) { out = 'DENIED:' + e.code; }
  res.end(out);
}).listen(Number(process.env.PORT), '127.0.0.1');
`);
  await preview.start(ws.dir);
  const r = await request(`http://127.0.0.1:${port}/leak`);
  assert.match(r.body, /^DENIED:/, `the preview must not read outside its folder, got: ${r.body}`);
  assert.ok(!r.body.includes('SECRET-CANARY'));
});

test('stop kills the process, frees the port, and lets the staging folder be deleted (Windows file locks)', async () => {
  await preview.start(ws.dir);
  assert.equal(await canConnect(port), true);
  await preview.stop();
  assert.equal(preview.running(), false);
  await waitFor(async () => !(await canConnect(port)), { what: 'the port to be freed' });
  await ws.discard(); // would throw if the process still held files open
  assert.equal(fs.existsSync(ws.dir), false);
});

test('stop is safe when nothing is running, and when called twice', async () => {
  await preview.stop();
  await preview.start(ws.dir);
  await Promise.all([preview.stop(), preview.stop()]);
  await preview.stop();
  assert.equal(preview.running(), false);
});

test('a second start while one is running is refused, and the first keeps running', async () => {
  await preview.start(ws.dir);
  await assert.rejects(preview.start(ws.dir), /already/i);
  assert.equal((await request(`http://127.0.0.1:${port}/health`)).status, 200);
});

test('it can be started again after a stop', async () => {
  await preview.start(ws.dir);
  await preview.stop();
  await preview.start(ws.dir);
  assert.equal((await request(`http://127.0.0.1:${port}/health`)).status, 200);
});

test('a port that something else is already using is refused, and that other program is left alone', async () => {
  const other = http.createServer((req, res) => res.end('i am somebody else'));
  await new Promise((r) => other.listen(port, '127.0.0.1', r));
  try {
    const err = await preview.start(ws.dir).catch((e) => e);
    assert.ok(err instanceof Error, 'it must refuse');
    assert.match(err.message, new RegExp(String(port)));
    assert.match(err.message, /already in use|in use/i);
    assert.equal(preview.running(), false);
    assert.equal((await request(`http://127.0.0.1:${port}/`)).body, 'i am somebody else', 'it never treated the other server as its own');
  } finally {
    await new Promise((r) => other.close(r));
  }
});

test('an app that crashes on start is refused in plain words and leaves nothing running', async () => {
  writeServer(CRASH_ON_START);
  const err = await preview.start(ws.dir).catch((e) => e);
  assert.ok(err instanceof Error);
  assert.match(err.message, /preview/i);
  assert.ok(!err.message.includes(ws.dir) && !/[A-Z]:\\/.test(err.message), 'no real paths');
  assert.equal(preview.running(), false);
  assert.equal(await canConnect(port), false);
  await ws.discard();
});

test('an app that never starts listening is refused after the timeout and cleaned up', async () => {
  writeServer(NEVER_LISTENS);
  const quick = createPreview({ port, timeoutMs: 800 });
  const t0 = Date.now();
  await assert.rejects(quick.start(ws.dir), /did not (start|answer)/i);
  assert.ok(Date.now() - t0 < 6000);
  assert.equal(quick.running(), false);
  await ws.discard(); // the process is gone, so its folder can go
});

test('if the previewed app exits by itself, running() turns false', async () => {
  writeServer(`import http from 'node:http';
http.createServer((req, res) => { if (req.url === '/die') { res.end('bye'); setTimeout(() => process.exit(0), 20); return; } res.end('ok'); }).listen(Number(process.env.PORT), '127.0.0.1');
`);
  await preview.start(ws.dir);
  await request(`http://127.0.0.1:${port}/die`);
  await waitFor(() => !preview.running(), { what: 'the preview to notice the exit' });
  await preview.stop();
});

test('only a real port number is accepted', () => {
  for (const bad of [0, -1, 1.5, 70000, '3003', NaN, null, undefined]) {
    assert.throws(() => createPreview({ port: bad }), /port/i, String(bad));
  }
});
