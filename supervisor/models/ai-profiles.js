// AI profiles (MVP PRD section 20): several named provider profiles, one of them active.
//
// Stored in state/ai-profiles.json, which the sandboxed app and the agent cannot read (state/ is outside app/).
// Until the first change is saved the store simply follows .env (one profile, whose key stays in .env and is
// never copied). The key is held non-enumerable and is never part of anything the console API returns.
// Where a key may be SENT is the same rule as AI_BASE_URL: https (http only for this computer), no login,
// query or fragment. Changing where a key goes needs the key typed again, so a saved key can not be redirected.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { normalizeBaseUrl } from '../services/providers/base-url.js';
import { DEFAULT_OPENAI_BASE_URL } from '../constants/providers.js';

const FILE_VERSION = 1;
const MAX_PROFILES = 20;
const PROVIDERS = new Set(['anthropic', 'openai']);
const MODEL_RE = /^[A-Za-z0-9._:/@+-]{1,100}$/;
const KEY_RE = /^[\x21-\x7e]{1,512}$/; // printable ASCII, no spaces or control characters
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

/** An error whose message is written for the owner and is safe to show. */
export class ProfileError extends Error {
  /** @param {number} httpStatus @param {string} code @param {string} message */
  constructor(httpStatus, code, message) {
    super(message);
    this.name = 'ProfileError';
    this.httpStatus = httpStatus;
    this.code = code;
    this.expose = true;
  }
}
const invalid = (/** @type {string} */ message) => new ProfileError(400, 'invalid_request', message);

/**
 * @typedef {Object} Profile  what the store keeps. `apiKey` is non-enumerable once handed out.
 * @property {string} id
 * @property {string} name
 * @property {'anthropic'|'openai'} provider
 * @property {string|null} baseUrl  openai only
 * @property {string} model
 * @property {string} apiKey
 * @property {boolean} fromEnv  the key is the one in .env (not stored here)
 */

/** Hands out a copy whose key does not show up in JSON, Object.keys or console.log. @param {Profile} p */
function withHiddenKey(p) {
  const { apiKey, ...rest } = p;
  return Object.defineProperty({ ...rest }, 'apiKey', { value: apiKey, enumerable: false });
}

/** @param {unknown} raw */
function checkName(raw) {
  if (typeof raw !== 'string') throw invalid('Give the profile a name.');
  const name = raw.trim();
  if (name.length < 1 || name.length > 60 || CONTROL_RE.test(name)) throw invalid('The name must be 1 to 60 characters, on one line.');
  return name;
}

/** @param {unknown} raw */
function checkProvider(raw) {
  if (typeof raw !== 'string' || !PROVIDERS.has(raw)) throw invalid('The provider must be "anthropic" or "openai" (any OpenAI-compatible server).');
  return /** @type {'anthropic'|'openai'} */ (raw);
}

/** @param {unknown} raw */
function checkModel(raw) {
  const model = typeof raw === 'string' ? raw.trim() : '';
  if (!MODEL_RE.test(model)) throw invalid('Give the model name, for example claude-sonnet-5-5 or llama-3.3-70b-versatile (letters, digits and . _ : / @ + - only).');
  return model;
}

/** Same rules as AI_BASE_URL, and Anthropic can never have an address. @param {'anthropic'|'openai'} provider @param {unknown} raw */
function checkBaseUrl(provider, raw) {
  const given = typeof raw === 'string' ? raw.trim() : '';
  if (provider === 'anthropic') {
    if (given) throw invalid('An address can only be set for an OpenAI-compatible provider. It is never used for Anthropic, so it can not redirect that key.');
    return null;
  }
  if (!given) return DEFAULT_OPENAI_BASE_URL;
  try {
    return normalizeBaseUrl(given).url;
  } catch (err) {
    throw invalid(String(/** @type {Error} */ (err).message).replace(/^AI_BASE_URL/, 'The address')); // never echoes the value
  }
}

/** @param {unknown} raw */
function checkKey(raw) {
  if (typeof raw !== 'string' || !KEY_RE.test(raw)) throw invalid('The key must be 1 to 512 characters with no spaces or line breaks.');
  return raw;
}

/** Validates a profile that was read from disk: a hand-edited file gets the same rules as the API. @param {any} p @returns {Profile} */
function validStored(p) {
  if (!p || typeof p !== 'object' || typeof p.id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(p.id)) throw new Error('bad profile');
  const provider = checkProvider(p.provider);
  const fromEnv = p.fromEnv === true;
  if (!fromEnv && typeof p.apiKey !== 'string') throw new Error('bad key');
  return { id: p.id, name: checkName(p.name), provider, baseUrl: checkBaseUrl(provider, p.baseUrl), model: checkModel(p.model), apiKey: fromEnv ? '' : /** @type {string} */ (p.apiKey) && checkKey(p.apiKey), fromEnv };
}

function sleepSync(/** @type {number} */ ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export class ProfileStore {
  #envKey;
  /** @type {Profile[]} */
  #profiles = [];
  /** @type {string|null} */
  #activeId = null;

  /**
   * @param {{ file: string, seed: { provider: 'anthropic'|'openai', model: string, baseUrl?: string }, envKey?: string }} o
   *   seed is the setting from .env: it is the only profile until the owner saves a change here.
   */
  constructor({ file, seed, envKey = '' }) {
    this.file = file;
    this.#envKey = envKey;
    /** @type {string|null} set when the file exists but cannot be used; nothing is then changed or replaced */
    this.problem = null;
    if (fs.existsSync(file)) {
      try {
        const data = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (!data || data.version !== FILE_VERSION || !Array.isArray(data.profiles) || data.profiles.length < 1 || data.profiles.length > MAX_PROFILES) throw new Error('bad shape');
        this.#profiles = data.profiles.map(validStored);
        if (!this.#profiles.some((p) => p.id === data.activeId)) throw new Error('no active profile');
        this.#activeId = data.activeId;
      } catch {
        this.#profiles = [];
        this.problem =
          `The AI profiles file is damaged and cannot be read, so the AI model can not be chosen or changed here. ` +
          `The file is: ${file} Copy the backup "${file}.bak" over it, or delete the file to go back to the settings in .env.`;
      }
    } else {
      const provider = checkProvider(seed.provider);
      this.#profiles = [{ id: 'default', name: 'From .env', provider, baseUrl: checkBaseUrl(provider, seed.baseUrl), model: checkModel(seed.model), apiKey: '', fromEnv: true }];
      this.#activeId = 'default';
    }
  }

  #requireUsable() {
    if (this.problem) throw new ProfileError(503, 'profiles_unreadable', this.problem);
  }

  /** @param {Profile} p */
  #keyOf(p) {
    return p.fromEnv ? this.#envKey : p.apiKey;
  }

  /** What the console may see: never the key, only whether one is set and its last four characters. @param {Profile} p */
  #publicView(p) {
    const key = this.#keyOf(p);
    return {
      id: p.id,
      name: p.name,
      provider: p.provider,
      baseUrl: p.baseUrl,
      host: p.baseUrl ? new URL(p.baseUrl).host : 'api.anthropic.com',
      model: p.model,
      fromEnv: p.fromEnv,
      keySet: key !== '',
      keyHint: key.length >= 12 ? key.slice(-4) : '',
      active: p.id === this.#activeId,
    };
  }

  list() {
    return { activeId: this.#activeId, problem: this.problem, profiles: this.#profiles.map((p) => this.#publicView(p)) };
  }

  /** The full profile, key included (non-enumerable). For building an adapter only. @param {string} id */
  get(id) {
    this.#requireUsable();
    const p = this.#profiles.find((x) => x.id === id);
    if (!p) throw new ProfileError(404, 'not_found', 'No such AI profile.');
    return withHiddenKey({ ...p, apiKey: this.#keyOf(p) });
  }

  /** The profile changes are made with. */
  active() {
    this.#requireUsable();
    return this.get(/** @type {string} */ (this.#activeId));
  }

  /** @param {unknown} input */
  create(input) {
    this.#requireUsable();
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid('Send the profile as an object.');
    const o = /** @type {Record<string, unknown>} */ (input);
    if (this.#profiles.length >= MAX_PROFILES) throw invalid(`At most ${MAX_PROFILES} profiles can be saved. Delete one first.`);
    const name = checkName(o.name);
    this.#requireUniqueName(name);
    const provider = checkProvider(o.provider);
    const p = {
      id: crypto.randomBytes(8).toString('hex'),
      name,
      provider,
      baseUrl: checkBaseUrl(provider, o.baseUrl),
      model: checkModel(o.model),
      apiKey: o.apiKey === undefined || o.apiKey === '' ? '' : checkKey(o.apiKey),
      fromEnv: false,
    };
    this.#profiles.push(p);
    this.#persist();
    return this.#publicView(p);
  }

  /**
   * Fields not given stay as they are. An empty key means "keep the key"; `clearKey: true` removes it.
   * @param {string} id @param {unknown} input
   */
  update(id, input) {
    this.#requireUsable();
    const i = this.#profiles.findIndex((x) => x.id === id);
    if (i < 0) throw new ProfileError(404, 'not_found', 'No such AI profile.');
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid('Send the changes as an object.');
    const o = /** @type {Record<string, unknown>} */ (input);
    const cur = this.#profiles[i];
    const name = o.name === undefined ? cur.name : checkName(o.name);
    if (name !== cur.name) this.#requireUniqueName(name);
    const provider = o.provider === undefined ? cur.provider : checkProvider(o.provider);
    const baseUrl = checkBaseUrl(provider, o.baseUrl === undefined ? cur.baseUrl : o.baseUrl);
    const model = o.model === undefined ? cur.model : checkModel(o.model);
    const newKey = o.apiKey === undefined || o.apiKey === '' ? '' : checkKey(o.apiKey);

    // The key follows the address. If the address (or the provider) changes, the old key is not sent to it:
    // the owner must type the key for the new place, or clear it on purpose.
    const moved = provider !== cur.provider || baseUrl !== cur.baseUrl;
    if (moved && !newKey && o.clearKey !== true && this.#keyOf(cur) !== '') {
      throw invalid('You changed where requests are sent, so type the API key again (or choose "remove the key"). A saved key is never sent to a new address without that.');
    }
    /** @type {Profile} */
    const next = { ...cur, name, provider, baseUrl, model };
    if (newKey) Object.assign(next, { apiKey: newKey, fromEnv: false });
    else if (o.clearKey === true || moved) Object.assign(next, { apiKey: '', fromEnv: false });
    this.#profiles[i] = next;
    this.#persist();
    return this.#publicView(next);
  }

  /** @param {string} id */
  activate(id) {
    this.#requireUsable();
    if (!this.#profiles.some((p) => p.id === id)) throw new ProfileError(404, 'not_found', 'No such AI profile.');
    this.#activeId = id;
    this.#persist();
    return this.list();
  }

  /** @param {string} id */
  remove(id) {
    this.#requireUsable();
    if (!this.#profiles.some((p) => p.id === id)) throw new ProfileError(404, 'not_found', 'No such AI profile.');
    if (id === this.#activeId) throw new ProfileError(409, 'conflict', 'That is the active profile. Make another profile active first, then delete this one.');
    this.#profiles = this.#profiles.filter((p) => p.id !== id);
    this.#persist();
  }

  /** @param {string} name */
  #requireUniqueName(name) {
    if (this.#profiles.some((p) => p.name.toLowerCase() === name.toLowerCase())) throw invalid('A profile with that name already exists.');
  }

  #persist() {
    const data = { version: FILE_VERSION, activeId: this.#activeId, profiles: this.#profiles.map((p) => ({ ...p, apiKey: p.fromEnv ? '' : p.apiKey })) };
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
    if (fs.existsSync(this.file)) fs.copyFileSync(this.file, `${this.file}.bak`);
    // Windows can briefly refuse a rename while antivirus or an indexer holds the file.
    for (let attempt = 0; ; attempt++) {
      try {
        fs.renameSync(tmp, this.file);
        return;
      } catch (err) {
        if (attempt >= 8 || !['EPERM', 'EBUSY', 'EACCES'].includes(/** @type {any} */ (err).code)) throw err;
        sleepSync(15 * (attempt + 1));
      }
    }
  }
}
