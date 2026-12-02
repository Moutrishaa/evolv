// Recovery console: the Models tab (MVP PRD section 20). Add, edit, test, activate and delete AI profiles.
// Loaded after console.js, which provides currentKey() and LoginNeeded. Everything the server sends is written
// with textContent, never innerHTML. The API key is only ever sent TO the server (in the Authorization-protected
// request body when saved); the server never sends one back, so the key box always starts empty.
(() => {
  const els = {
    list: document.getElementById('models-list'),
    message: document.getElementById('models-message'),
    form: document.getElementById('model-form'),
    formTitle: document.getElementById('model-form-title'),
    name: document.getElementById('model-name'),
    provider: document.getElementById('model-provider'),
    urlRow: document.getElementById('model-url-row'),
    url: document.getElementById('model-url'),
    model: document.getElementById('model-model'),
    key: document.getElementById('model-key'),
    keyFlag: document.getElementById('model-key-flag'),
    keyHelp: document.getElementById('model-key-help'),
    clearRow: document.getElementById('model-clear-row'),
    clear: document.getElementById('model-clear'),
    save: document.getElementById('model-save'),
    cancel: document.getElementById('model-cancel'),
  };
  const PROVIDER_LABELS = { anthropic: 'Anthropic', openai: 'OpenAI-compatible' };
  let editingId = null; // the profile being edited, or null when adding
  let editingProfile = null; // the same profile as the server sent it, to know whether its saved key still applies
  // A key is optional only for a server on this computer (PRD section 16): the address must be exactly one of these hosts.
  const LOCAL_ADDRESS = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?(\/|$)/i;
  let busy = false;
  let shown = ''; // what the list currently shows, to redraw only on a change

  function say(text, problem) {
    els.message.textContent = text;
    els.message.hidden = !text;
    els.message.className = problem ? 'problem' : '';
  }

  /** One request with the token. Returns { ok, status, body } and never throws. */
  async function api(method, path, body) {
    try {
      const key = currentKey();
      if (!key) throw new LoginNeeded();
      const headers = { Authorization: 'Bearer ' + key };
      const init = { method, cache: 'no-store', headers };
      if (body !== undefined) {
        headers['Content-Type'] = 'application/json';
        init.body = JSON.stringify(body);
      } else if (method === 'POST') {
        headers['Content-Type'] = 'application/json';
        init.body = '{}';
      }
      const res = await fetch('/api' + path, init);
      let data = null;
      try { data = await res.json(); } catch { /* no JSON body */ }
      return { ok: res.ok, status: res.status, body: data };
    } catch (err) {
      return { ok: false, status: 0, body: { error: { message: err instanceof LoginNeeded ? 'Sign in first, then try again.' : 'Could not reach the supervisor.' } } };
    }
  }
  const problemText = (r) => (r.body && r.body.error && r.body.error.message) || 'That did not work (error ' + r.status + ').';

  /** Marks the API key as required (*) or optional, depending on what is selected. Display only: the server decides. */
  function syncKeyFlag() {
    const openai = els.provider.value === 'openai';
    const address = openai ? els.url.value.trim() : '';
    const local = openai && LOCAL_ADDRESS.test(address);
    const p = editingProfile;
    // A saved key is never sent to a new place without typing it again, so a changed provider or address needs one.
    const moved = Boolean(p) && (els.provider.value !== p.provider || address !== (p.baseUrl || ''));
    let text = '*';
    let kind = 'req';
    if (p && p.keySet && !moved) {
      text = '(optional: leave blank to keep the saved key)';
      kind = 'opt';
    } else if (local) {
      text = '(optional for a server on this computer)';
      kind = 'opt';
    }
    els.keyFlag.textContent = text;
    els.keyFlag.className = kind;
    els.key.required = kind === 'req';
  }

  function syncForm() {
    const openai = els.provider.value === 'openai';
    els.urlRow.hidden = !openai;
    syncKeyFlag();
  }

  /** Back to "Add a model" with empty fields. The form is always on screen, so there is nothing to close. */
  function resetForm() {
    editingId = null;
    editingProfile = null;
    els.formTitle.textContent = 'Add a model';
    els.name.value = '';
    els.provider.value = 'anthropic';
    els.url.value = '';
    els.model.value = '';
    els.key.value = ''; // never leave a typed key sitting in the page
    els.clear.checked = false;
    els.clearRow.hidden = true;
    els.keyHelp.textContent = 'Paste the key from your AI provider. It is stored only on this computer, and never shown again. (A key is optional for a server on this computer.)';
    syncForm();
  }

  /** Loads a saved model into the same form and brings the form into view. */
  function openForm(profile) {
    editingId = profile.id;
    editingProfile = profile;
    els.formTitle.textContent = 'Edit ' + profile.name;
    els.name.value = profile.name;
    els.provider.value = profile.provider;
    els.url.value = profile.baseUrl ? profile.baseUrl : '';
    els.model.value = profile.model;
    els.key.value = '';
    els.clear.checked = false;
    els.clearRow.hidden = !profile.keySet;
    els.keyHelp.textContent = profile.keySet
      ? 'A key is saved (ends in ' + (profile.keyHint || '...') + '). Leave this blank to keep it. If you change the provider or the address you must type the key again.'
      : 'Paste the key from your AI provider. It is stored only on this computer, and never shown again. (A key is optional for a server on this computer.)';
    syncForm();
    if (typeof els.form.scrollIntoView === 'function') els.form.scrollIntoView({ block: 'start' });
    els.name.focus();
  }

  function button(label, onClick, { off = false, title = '' } = {}) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = label;
    b.disabled = off || busy;
    if (title) b.title = title;
    b.addEventListener('click', onClick);
    return b;
  }

  function row(p) {
    const li = document.createElement('li');
    li.className = p.active ? 'current' : '';
    const head = document.createElement('div');
    head.className = 'version-head';
    const name = document.createElement('strong');
    name.textContent = p.name;
    head.append(name);
    if (p.active) {
      const badge = document.createElement('span');
      badge.className = 'version-kind';
      badge.textContent = 'In use';
      head.append(badge);
    }
    li.append(head);
    const detail = document.createElement('div');
    detail.className = 'version-detail';
    const key = p.keySet ? (p.fromEnv ? 'key from the .env file' : 'key saved' + (p.keyHint ? ' (ends in ' + p.keyHint + ')' : '')) : 'no key';
    detail.textContent = [PROVIDER_LABELS[p.provider] || p.provider, 'model ' + p.model, 'requests go to ' + p.host, key].join('  |  ');
    li.append(detail);
    const buttons = document.createElement('div');
    buttons.className = 'version-buttons';
    buttons.append(
      button('Make active', () => run(() => api('POST', '/models/' + p.id + '/activate'), 'Now using ' + p.name + ' for new changes.'), { off: p.active, title: p.active ? 'This profile is already in use.' : 'Use this model for the next change.' }),
      button('Test', () => test(p), { title: 'Sends one very small request to check the key, address and model. It uses a few tokens.' }),
      button('Edit', () => openForm(p)),
      button('Delete', () => { if (confirm('Delete "' + p.name + '"?')) run(() => api('DELETE', '/models/' + p.id), 'Deleted ' + p.name + '.'); }, { off: p.active, title: p.active ? 'Make another profile active first.' : '' }),
    );
    li.append(buttons);
    return li;
  }

  function render(data) {
    const key = JSON.stringify(data) + busy;
    if (key === shown) return;
    shown = key;
    els.list.replaceChildren(...data.profiles.map(row));
    if (editingId && !data.profiles.some((p) => p.id === editingId)) resetForm(); // the model being edited was removed
    if (data.problem) say(data.problem, true);
  }

  async function run(action, doneText) {
    if (busy) return;
    busy = true;
    shown = '';
    say('Working...');
    const r = await action();
    busy = false;
    shown = '';
    say(r.ok ? doneText : problemText(r), !r.ok);
    await refreshModels();
  }

  async function test(p) {
    if (busy) return;
    busy = true;
    shown = '';
    say('Testing ' + p.name + '. This can take a few seconds...');
    const r = await api('POST', '/models/' + p.id + '/test');
    busy = false;
    shown = '';
    if (r.ok && r.body && r.body.ok) say('It works. ' + p.name + ' answered in ' + Math.max(1, Math.round(r.body.ms / 100) / 10) + ' s, using ' + r.body.tokens + ' tokens (counted in your budget).');
    else say('That did not work: ' + (r.ok && r.body && r.body.message ? r.body.message : problemText(r)), true);
    await refreshModels();
  }

  els.provider.addEventListener('change', syncForm);
  els.url.addEventListener('input', syncKeyFlag);
  els.cancel.addEventListener('click', resetForm);
  els.form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (busy) return;
    const payload = { name: els.name.value, provider: els.provider.value, model: els.model.value };
    if (els.provider.value === 'openai') payload.baseUrl = els.url.value;
    else payload.baseUrl = '';
    if (els.key.value) payload.apiKey = els.key.value;
    if (editingId && els.clear.checked) payload.clearKey = true;
    const wasEditing = editingId;
    busy = true;
    say('Saving...');
    const r = wasEditing ? await api('PUT', '/models/' + wasEditing, payload) : await api('POST', '/models', payload);
    busy = false;
    els.key.value = ''; // whatever happened, the typed key is not kept
    shown = '';
    if (r.ok) {
      resetForm();
      say(wasEditing ? 'Saved.' : 'Added. Press "Make active" to use it for new changes.');
    } else {
      say(problemText(r), true);
    }
    await refreshModels();
  });

  /** Called by console.js when the Models tab is shown, and every few seconds while it is. */
  globalThis.refreshModels = async function refreshModels() {
    const r = await api('GET', '/models');
    if (r.status === 401) throw new LoginNeeded();
    if (r.status === 404) {
      say('The Models tab is not available in this mode.', true);
      els.save.disabled = true;
      return;
    }
    if (!r.ok) {
      say(problemText(r), true);
      return;
    }
    els.save.disabled = busy || Boolean(r.body.problem);
    render(r.body);
  };
  const refreshModels = globalThis.refreshModels;
  resetForm(); // the form starts in "Add a model" mode
})();
