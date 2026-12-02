// Ask about a project: the new .env settings have safe defaults and are validated like the others.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../../supervisor/config/config.js';
import { ROOT } from '../../test-fixtures/helpers/helpers.js';

test('safe defaults', () => {
  const { ask } = loadConfig({ envText: '', env: {} });
  assert.deepEqual(ask, { repoMaxMb: 50, repoMaxFiles: 5000, repoMaxFileKb: 512, repoFetchTimeoutS: 120, askMaxSteps: 20, askTokenLimit: 30000 });
});

test('each setting can be changed from .env or the environment', () => {
  const { ask } = loadConfig({ envText: 'REPO_MAX_MB=10\nREPO_MAX_FILES=100\nREPO_MAX_FILE_KB=64\nREPO_FETCH_TIMEOUT_S=30\nASK_MAX_STEPS=5\nASK_TOKEN_LIMIT=9000\n', env: {} });
  assert.deepEqual(ask, { repoMaxMb: 10, repoMaxFiles: 100, repoMaxFileKb: 64, repoFetchTimeoutS: 30, askMaxSteps: 5, askTokenLimit: 9000 });
  assert.equal(loadConfig({ envText: 'REPO_MAX_MB=10', env: { REPO_MAX_MB: '7' } }).ask.repoMaxMb, 7);
});

test('a bad value is refused at start-up with the setting named', () => {
  for (const k of ['REPO_MAX_MB', 'REPO_MAX_FILES', 'REPO_MAX_FILE_KB', 'REPO_FETCH_TIMEOUT_S', 'ASK_MAX_STEPS', 'ASK_TOKEN_LIMIT']) {
    for (const bad of ['0', '-1', 'abc', '1.5']) assert.throws(() => loadConfig({ envText: `${k}=${bad}`, env: {} }), new RegExp(k));
  }
});

test('.env.example lists every new setting, with a comment', () => {
  const text = fs.readFileSync(path.join(ROOT, '.env.example'), 'utf8');
  for (const k of ['REPO_MAX_MB', 'REPO_MAX_FILES', 'REPO_MAX_FILE_KB', 'REPO_FETCH_TIMEOUT_S', 'ASK_MAX_STEPS', 'ASK_TOKEN_LIMIT']) {
    const m = new RegExp(String.raw`^((?:#.*\r?\n)+)${k}=\d+\s*$`, 'm').exec(text);
    assert.ok(m, `${k} must be in .env.example, with a comment above it`);
  }
  assert.ok(loadConfig({ envText: text, env: {} }).ask.repoMaxMb > 0, '.env.example loads');
});
