// The preview (MVP PRD section 17): a staged change kept running while it waits for the owner's
// approval. It is the SAME sandbox as the live app and the verifier (spawnSandboxed), with a fresh
// empty data/ inside the staging folder, on one fixed loopback port. It never sees real data.
//
// Only one preview exists at a time. The caller stops it before the staging folder is deleted or
// promoted, because on Windows a running process keeps its files locked.
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSandboxed } from '../models/app-process.js';
import { waitForHealth, stopChild } from './verify.js';

/** The only kind of address the console is ever given for a preview. @param {number} port */
export const previewUrl = (port) => `http://127.0.0.1:${port}/`;

/** True if nothing is listening on this loopback port. @param {number} port */
function portIsFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.listen(port, '127.0.0.1', () => srv.close(() => resolve(true)));
  });
}

/**
 * @param {{ port: number, timeoutMs?: number }} o
 */
export function createPreview({ port, timeoutMs = 8000 }) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('The preview needs a real port number (1 to 65535).');

  /** @type {import('node:child_process').ChildProcess|null} */
  let child = null;
  let exited = Promise.resolve();
  let dead = false;
  let starting = false;
  /** @type {Promise<void>|null} */
  let stopping = null;

  const seconds = Math.max(1, Math.round(timeoutMs / 1000));

  function stop() {
    if (!child) return stopping ?? Promise.resolve();
    const c = child;
    const done = exited;
    child = null;
    stopping = stopChild(c, done).finally(() => {
      stopping = null;
    });
    return stopping;
  }

  return {
    /** True while the previewed app is alive. */
    running: () => child !== null && !dead,

    /**
     * Starts the staged app in `dir`. Resolves when /health answers; otherwise refuses in plain words
     * and leaves nothing running.
     * @param {string} dir the staging folder
     */
    async start(dir) {
      if (child && dead) child = null; // it exited by itself earlier
      if (child || starting || stopping) throw new Error('A preview is already running.');
      starting = true;
      try {
        // Never treat another program on this port as the preview.
        if (!(await portIsFree(port))) {
          throw new Error(`The preview could not start because port ${port} is already in use. Set PREVIEW_PORT in .env to a free port, or close the program that is using it.`);
        }
        const dataDir = path.join(dir, 'data');
        fs.rmSync(dataDir, { recursive: true, force: true });
        fs.mkdirSync(dataDir, { recursive: true });

        dead = false;
        const c = spawnSandboxed({ appDir: dir, dataDir, port });
        child = c;
        exited = new Promise((resolve) =>
          c.once('exit', () => {
            dead = true;
            resolve();
          }),
        );
        c.on('error', () => {
          dead = true;
        });
        c.stdout?.resume(); // never let a full pipe stall the app; its output is not kept
        c.stderr?.resume();

        const healthy = await waitForHealth({ port, timeoutMs, isDead: () => dead });
        if (!healthy) {
          const stoppedEarly = dead;
          await stop();
          throw new Error(
            stoppedEarly
              ? 'The preview app stopped right after it started, so this change could not be previewed.'
              : `The preview did not start: the app did not answer on /health within ${seconds} seconds.`,
          );
        }
        return { port };
      } finally {
        starting = false;
      }
    },

    stop,
  };
}
