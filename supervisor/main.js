// Supervisor entry point. Everything binds to 127.0.0.1 only.
//   PORT (3000)          app origin:     proxy to the sandboxed app; /_evolv/api = submit/cancel/progress only
//   CONSOLE_PORT (3002)  console origin: recovery console + full API, bearer token required
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig } from './config/config.js';
import { AppProcess } from './models/app-process.js';
import { ensureSeeded, listVersions, undoableVersion, redoableVersion } from './models/versions.js';
import { promote, applyVersion } from './services/promote.js';
import { createProxy } from './controllers/proxy.controller.js';
import { createConsoleApi } from './routes/console.routes.js';
import { createAppApi, createFrontHandler } from './routes/app.routes.js';
import { ensureConsoleKey } from './middleware/auth.js';
import { Ledger } from './models/ledger.js';
import { ProfileStore } from './models/ai-profiles.js';
import { createProviderHub } from './services/providers/hub.js';
import { createModelsController } from './controllers/models.controller.js';
import { ChangeRunner, ChangeError } from './services/change-runner.js';
import { RepoStore } from './models/repo-store.js';
import { RepoTokenStore } from './models/repo-token-store.js';
import { AskService } from './services/ask-service.js';
import { createAskRoutes } from './controllers/ask.controller.js';
import { ASK_TIMEOUT_MS } from './constants/ask.js';
import { sweepWorkspaces } from './models/workspace.js';
import { verifyWorkspace, createAppControl } from './services/verify.js';
import { EventHub } from './models/event-hub.js';
import { CHANGE_TIMEOUT_MS } from './constants/limits.js';
import { createChangeRoutes } from './controllers/change.controller.js';
import { createConsoleController } from './controllers/console.controller.js';
import { createPreview } from './services/preview.js';
import { buildReviewLoader } from './views/review-loader.js';
import { REVIEW_TAG } from './constants/http.js';

/**
 * @param {{ config: import('./config/config.js').Config, root: string, appPort?: number, aiBaseUrl?: string, verifySettleMs?: number, aiRetryDelayMs?: number, reviewTimeoutMs?: number,
 *   provider?: { assertReady: () => void, complete: Function }, dataRoot?: string, demo?: { banner: string },
 *   repoSource?: { cloneUrl: (link: any) => string, allowFile: boolean } }} o
 *   Optional hooks, all set only by code that starts the supervisor, never read from .env or the environment:
 *   aiBaseUrl, verifySettleMs and aiRetryDelayMs (tests), provider (a stand-in for the AI), dataRoot (where app/ and state/ live,
 *   default: root), demo (shows a banner and reports mode "demo") and repoSource (tests: fetch a "GitHub" link from a local
 *   repository). `npm start` sets none of them.
 */
export async function startSupervisor({ config, root, appPort = config.port + 1, aiBaseUrl, verifySettleMs = 2000, aiRetryDelayMs, reviewTimeoutMs, provider: providerOverride, dataRoot = root, demo, repoSource }) {
  const appDir = path.join(dataRoot, 'app');
  const dataDir = path.join(appDir, 'data');
  const stateDir = path.join(dataRoot, 'state'); // outside app/: the sandbox cannot read it
  const workspacesDir = path.join(stateDir, 'workspaces');
  const consoleKey = ensureConsoleKey(stateDir);

  await ensureSeeded({ seedDir: path.join(root, 'seed'), appDir });
  await sweepWorkspaces({ appDir, workspacesDir }); // nothing can be running yet: leftovers are from a crash

  // A damaged usage file must not stop the supervisor (the console has to stay reachable):
  // the ledger reports the problem and blocks changes instead.
  const ledger = new Ledger({ file: path.join(stateDir, 'usage.json'), totalBudget: config.tokenBudget, changeLimit: config.changeTokenLimit });
  // AI profiles (MVP PRD section 20): until the owner saves one in the console's Models tab, the only profile is the
  // one in .env. The provider the runner uses is built from whichever profile is active when a change starts.
  const profiles = new ProfileStore({
    file: path.join(stateDir, 'ai-profiles.json'),
    seed: { provider: config.provider, model: config.model, baseUrl: config.baseUrl },
    envKey: config.apiKey,
  });
  const providerHub = createProviderHub({ store: profiles, baseUrlOverride: aiBaseUrl, retryDelayMs: aiRetryDelayMs });
  const provider = providerOverride ?? providerHub;
  // Where AI requests go, shown in the console (the host and model, never the key). Read at the time it is asked for,
  // because the active profile can change. A damaged profiles file must not break Status.
  const describeAi = () => {
    if (demo) return { provider: 'demo (scripted)', model: null, host: null };
    try {
      return providerHub.describe();
    } catch {
      return { provider: 'unavailable (the AI profiles file is damaged)', model: null, host: null };
    }
  };

  const app = new AppProcess({ appDir, dataDir, port: appPort });
  // The proxy adds the loader tag to the app's HTML pages, and the supervisor serves the loader. The loader shows the review
  // overlay (review mode) and the undo and redo bar (always). MVP PRD sections 18 and 19.
  const reviewLoader = buildReviewLoader({ consoleOrigin: 'http://127.0.0.1:' + config.consolePort });
  const proxy = createProxy({ getPort: () => appPort, injectTag: REVIEW_TAG });
  const control = createAppControl({ proc: app, port: appPort });

  // Progress events for the widget and the console. Real paths are scrubbed from everything it sends.
  const hub = new EventHub({ scrubPaths: [root, appDir, stateDir, workspacesDir] });
  // Review mode keeps a verified change running in a sandboxed preview, on its own fixed loopback port, until it is accepted or rejected.
  const preview = config.reviewMode ? createPreview({ port: config.previewPort, timeoutMs: config.verifyTimeoutMs }) : undefined;
  const changes = new ChangeRunner({
    appDir,
    workspacesDir,
    provider,
    ledger,
    maxSteps: config.agentMaxSteps,
    timeoutMs: CHANGE_TIMEOUT_MS,
    onEvent: (e) => hub.publish(/** @type {any} */ (e)),
    log: (line) => app.logs.push(line),
    reviewMode: config.reviewMode,
    repair: config.autoRepair, // one automatic repair after a failed verification (MVP PRD section 21)
    preview,
    previewPort: config.previewPort,
    reviewTimeoutMs,
    verify: (ws, opts) => verifyWorkspace({ dir: ws.dir, timeoutMs: config.verifyTimeoutMs, settleMs: verifySettleMs, consolePort: config.consolePort, ...opts }),
    promote: (args) => promote({ appDir, app: control, healthTimeoutMs: Math.max(config.verifyTimeoutMs, 10_000), ...args }),
  });
  // The same three routes on both origins: submit, cancel, progress. App pages get nothing else.
  const changeRoutes = createChangeRoutes({ runner: changes, hub });

  // "Ask about a project" (MVP PRD section 23): console origin only. It is given the repository store, the provider, the ledger
  // and its own progress hub, and nothing about app/ or the live app. Its folder is state/repos/, outside app/.
  const reposDir = path.join(stateDir, 'repos');
  const repos = new RepoStore({
    reposDir,
    limits: { maxBytes: config.ask.repoMaxMb * 1024 * 1024, maxFiles: config.ask.repoMaxFiles, maxFileBytes: config.ask.repoMaxFileKb * 1024 },
    fetchTimeoutMs: config.ask.repoFetchTimeoutS * 1000,
    source: repoSource,
    tokens: new RepoTokenStore({ file: path.join(stateDir, 'repo-token.json') }), // Phase 2: the token of a private repository, supervisor side only
  });
  const askHub = new EventHub({ scrubPaths: [root, appDir, stateDir, workspacesDir, reposDir, dataRoot] });
  const asker = new AskService({
    repos, provider, ledger, hub: askHub,
    maxSteps: config.ask.askMaxSteps, tokenLimit: config.ask.askTokenLimit, timeoutMs: ASK_TIMEOUT_MS,
    log: (line) => app.logs.push(line),
  });
  // Switching the AI profile is refused while a question runs, so a question uses one profile from start to end.
  const profileLock = {
    exclusive: /** @type {<T>(work: () => Promise<T>) => Promise<T>} */ (work) =>
      changes.exclusive(async () => {
        if (asker.busy) throw new ChangeError('busy', 'A question is being answered. Wait for it to finish, or cancel it.');
        return work();
      }),
  };

  const consoleApi = createConsoleApi({
    port: config.consolePort,
    key: consoleKey,
    consoleDir: path.join(root, 'console'),
    banner: demo?.banner,
    // The console page may frame the live app and the preview, and nothing else (SEC-15).
    frameOrigins: config.reviewMode ? [`http://127.0.0.1:${config.port}`, `http://127.0.0.1:${config.previewPort}`] : [],
    // The review page is shown inside the app page: framable by the app origin only, and it may frame only the live app and the preview.
    // The undo and redo bar page: framable by the app origin only, and it frames nothing.
    barFrame: { ancestors: [`http://127.0.0.1:${config.port}`, `http://localhost:${config.port}`] },
    reviewFrame: config.reviewMode
      ? { ancestors: [`http://127.0.0.1:${config.port}`, `http://localhost:${config.port}`], frameSrc: [`http://127.0.0.1:${config.port}`, `http://127.0.0.1:${config.previewPort}`] }
      : undefined,
    routes: {
      ...createConsoleController({
        appDir,
        app,
        ledger,
        changes,
        ai: describeAi,
        demo,
        reviewMode: config.reviewMode,
        liveUrl: `http://127.0.0.1:${config.port}/`,
        // Undo, redo and restore are verified by the same verifier and swapped in by the same promotion code as a change.
        applyPlan: (plan) =>
          applyVersion({
            appDir,
            workspacesDir,
            plan,
            app: control,
            healthTimeoutMs: Math.max(config.verifyTimeoutMs, 10_000),
            log: (line) => app.logs.push(line),
            verify: (ws) => verifyWorkspace({ dir: ws.dir, timeoutMs: config.verifyTimeoutMs, settleMs: verifySettleMs, consolePort: config.consolePort }),
          }),
      }),
      ...changeRoutes,
      // The Models tab. Console origin only. Not offered when a stand-in AI is used (demo mode), because the profiles would do nothing.
      ...(providerOverride ? {} : createModelsController({ store: profiles, ledger, changes: profileLock, baseUrlOverride: aiBaseUrl, retryDelayMs: aiRetryDelayMs })),
      // Ask about a project. Console origin only; not offered in demo mode, where the AI is a script.
      ...(demo ? {} : createAskRoutes({ service: asker, hub: askHub })),
    },
  });

  // The three yes/no flags the loader polls (MVP PRD section 19). Only booleans: nothing about the change or the history.
  // The version list is cached for a second, because every open page asks every two seconds.
  /** @type {{ at: number, versions: import('./models/versions.js').Version[] }} */
  let versionCache = { at: 0, versions: [] };
  const getFlags = async () => {
    if (Date.now() - versionCache.at > 1000) versionCache = { at: Date.now(), versions: await listVersions(appDir) };
    const pending = changes.review !== null;
    const quiet = changes.activeId === null && !pending; // nothing to undo or redo while a change runs or waits for review
    return { pending, undoable: quiet && undoableVersion(versionCache.versions) !== null, redoable: quiet && redoableVersion(versionCache.versions) !== null };
  };

  // Submit, cancel and progress. Nothing else may ever be added to this table.
  const appApi = createAppApi({ port: config.port, consolePort: config.consolePort, routes: changeRoutes, reviewLoader, getFlags });

  const server = http.createServer(createFrontHandler({ appApi, proxy }));
  const consoleServer = http.createServer((req, res) => void consoleApi.handle(req, res));
  /** @param {http.Server} srv @param {number} port */
  const listen = (srv, port) =>
    new Promise((resolve, reject) => {
      srv.once('error', reject);
      srv.listen(port, '127.0.0.1', () => resolve(undefined)); // SEC-8: loopback only
    });
  await listen(server, config.port);
  await listen(consoleServer, config.consolePort);

  app.start();

  return {
    server,
    consoleServer,
    app,
    consoleKey,
    changes,
    ledger,
    hub,
    profiles,
    asker,
    repos,
    get ai() {
      return describeAi();
    },
    async close() {
      await asker.shutdown(); // a fetch or question is stopped, so no git process or half-written copy is left behind
      await changes.shutdown(); // a change waiting for review is discarded and its preview stopped
      await app.stop();
      for (const srv of [server, consoleServer]) {
        srv.closeAllConnections();
        await new Promise((r) => srv.close(r));
      }
    },
  };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const root = path.resolve(import.meta.dirname, '..');
  const config = loadConfig({ envPath: path.join(root, '.env') });
  const sup = await startSupervisor({ config, root });
  console.log(`Evolv running at http://127.0.0.1:${config.port}`);
  // Shown so a wrong AI_BASE_URL is noticed before any request is sent. Never the key.
  const ai = sup.ai;
  console.log(`AI provider: ${ai.provider}${ai.model ? `, model ${ai.model}` : ''}${ai.host ? `, requests go to ${ai.host}` : ''}`);
  console.log(`Recovery console (signed-in link, keep it private): http://127.0.0.1:${config.consolePort}/#key=${sup.consoleKey}`);
  console.log('Later, run "npm run console" to open it again.');
  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    await sup.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
