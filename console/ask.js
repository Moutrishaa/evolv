// Recovery console: the "Ask about a project" tab (MVP PRD section 23). Loaded after console.js, which provides
// currentKey(). Everything the server sends is written with textContent, never innerHTML: the answer is built from
// a repository's files, which are untrusted text. Progress arrives over Server-Sent Events, read with fetch because
// the token travels in the Authorization header (an EventSource cannot send one).
(() => {
  const $ = (id) => document.getElementById(id);
  const els = {
    tab: $('tab-ask'),
    message: $('ask-message'),
    connectForm: $('ask-connect-form'),
    url: $('ask-url'),
    connect: $('ask-connect'),
    fetchProgress: $('ask-fetch-progress'),
    repo: $('ask-repo'),
    repoName: $('ask-repo-name'),
    details: $('ask-repo-details'),
    limits: $('ask-repo-limits'),
    refresh: $('ask-refresh'),
    remove: $('ask-remove'),
    fetchCancel: $('ask-fetch-cancel'),
    isPrivate: $('ask-private'),
    token: $('ask-token'),
    tokenRow: $('ask-token-row'),
    removeToken: $('ask-remove-token'),
    refreshTokenRow: $('ask-refresh-token-row'),
    refreshToken: $('ask-refresh-token'),
    questionForm: $('ask-question-form'),
    question: $('ask-question'),
    send: $('ask-send'),
    cancel: $('ask-cancel'),
    progress: $('ask-progress'),
    box: $('ask-answer-box'),
    notFound: $('ask-notfound'),
    answer: $('ask-answer'),
    files: $('ask-files'),
    filesTitle: $('ask-files-title'),
    meta: $('ask-meta'),
  };
  let status = null; // the last answer of GET /ask/repo
  let stream = null; // { id, kind, controller } while a progress stream is open
  let shown = ''; // what the repository card shows, to redraw only on a change

  function say(text, problem) {
    els.message.textContent = text;
    els.message.hidden = !text;
    els.message.className = problem ? 'problem' : '';
  }
  function setLine(el, text, problem) {
    el.textContent = text;
    el.hidden = !text;
    el.className = problem ? 'problem' : '';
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

  const fmtSize = (n) => (n >= 1024 * 1024 ? (n / (1024 * 1024)).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB');
  const plural = (n, word) => n + ' ' + word + (n === 1 ? '' : 's');

  function drawRepo(s) {
    const r = s.repo;
    const key = JSON.stringify([r, s.limits]);
    if (key === shown) return;
    shown = key;
    els.repo.hidden = !r;
    els.removeToken.hidden = !(r && r.private && r.tokenSet); // only when a token is actually saved
    els.refreshTokenRow.hidden = !(r && r.private && !r.tokenSet); // a private copy whose token was removed needs a new one to refresh
    if (!r) return;
    els.repoName.textContent = r.name;
    els.details.textContent = '';
    const left = r.skipped ? r.skipped.large + r.skipped.binary + r.skipped.links + r.skipped.other : 0;
    const rows = [
      ['Repository', r.name],
      ['Branch', r.branch],
      ['Commit', String(r.commit).slice(0, 10)],
      ['Size', fmtSize(r.bytes) + ' of text in ' + plural(r.files, 'file')],
      ['Fetched', new Date(r.fetchedAt).toLocaleString()],
    ];
    if (r.private) rows.push(['Access', r.tokenSet ? 'Private (a read-only token is saved on this computer)' : 'Private (no token is saved)']);
    if (left > 0) rows.push(['Left out', plural(left, 'file') + ' (too large, not text, or links), which the AI cannot read']);
    for (const [k, v] of rows) {
      const dt = document.createElement('dt');
      dt.textContent = k;
      const dd = document.createElement('dd');
      dd.textContent = v;
      els.details.append(dt, dd);
    }
    const l = s.limits;
    els.limits.textContent = l ? 'Limits: ' + l.maxMb + ' MB, ' + plural(l.maxFiles, 'file') + ', files up to ' + l.maxFileKb + ' KB. Hidden files such as .git, .env and .github are never shown to the AI.' : '';
  }

  /** Enables and disables the buttons from what the server says is running. */
  function syncControls() {
    const s = status;
    const jobRunning = Boolean(s && s.job);
    const questionRunning = Boolean(s && s.question);
    const hasRepo = Boolean(s && s.repo);
    els.connect.disabled = jobRunning || hasRepo || questionRunning;
    els.url.disabled = els.connect.disabled;
    els.refresh.disabled = !hasRepo || jobRunning || questionRunning;
    els.remove.disabled = !hasRepo || jobRunning || questionRunning;
    els.removeToken.disabled = jobRunning; // a fetch in progress is using it
    els.fetchCancel.hidden = !jobRunning;
    els.send.disabled = !hasRepo || jobRunning || questionRunning;
    els.cancel.hidden = !questionRunning;
  }

  /** Reads one progress stream. onEvent gets { type, data }. Resolves when the stream ends. */
  async function follow(id, kind, onEvent) {
    const key = currentKey();
    if (!key) return;
    const controller = new AbortController();
    stream = { id, kind, controller };
    try {
      const res = await fetch('/api/ask/jobs/' + id + '/events', { cache: 'no-store', signal: controller.signal, headers: { Authorization: 'Bearer ' + key, Accept: 'text/event-stream' } });
      if (!res.ok || !res.body) return;
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) !== -1) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          let type = 'message';
          let data = null;
          for (const line of block.split('\n')) {
            if (line.startsWith('event: ')) type = line.slice(7);
            else if (line.startsWith('data: ')) {
              try { data = JSON.parse(line.slice(6)); } catch { data = null; }
            }
          }
          if (data !== null || type !== 'message') onEvent({ type, data: data || {} });
        }
      }
    } catch {
      /* the stream was closed; the next status check shows the truth */
    } finally {
      if (stream && stream.id === id) stream = null;
    }
  }

  function onFetchEvent(ev) {
    if (ev.type === 'accepted') setLine(els.fetchProgress, 'Starting...');
    else if (ev.type === 'fetching') setLine(els.fetchProgress, 'Fetching a read-only copy from GitHub...');
    else if (ev.type === 'checking') setLine(els.fetchProgress, 'Checking the files...');
    else if (ev.type === 'done') {
      setLine(els.fetchProgress, 'Ready.');
      setTimeout(() => { if (!stream) setLine(els.fetchProgress, ''); }, 4000);
    } else if (ev.type === 'failed') {
      setLine(els.fetchProgress, '');
      say(ev.data.message || 'The repository could not be fetched.', true);
    }
    if (ev.type === 'done' || ev.type === 'failed') poll();
  }

  function toolText(d) {
    if (d.name === 'read_file') return 'Reading ' + (d.file || 'a file') + '...';
    if (d.name === 'list_files') return d.file ? 'Looking at the files in ' + d.file + '...' : 'Looking at the files...';
    if (d.name === 'search') return 'Searching the files...';
    if (d.name === 'finish') return 'Writing the answer...';
    return 'Working...';
  }

  function onAskEvent(ev) {
    if (ev.type === 'accepted') setLine(els.progress, 'Starting...');
    else if (ev.type === 'step') setLine(els.progress, 'The AI is thinking (step ' + ev.data.step + ')...');
    else if (ev.type === 'tool') setLine(els.progress, toolText(ev.data));
    else if (ev.type === 'waiting') setLine(els.progress, 'The AI provider is busy. Waiting ' + ev.data.seconds + ' seconds, then trying again...');
    else if (ev.type === 'done') {
      setLine(els.progress, '');
      showAnswer(ev.data);
    } else if (ev.type === 'failed') {
      setLine(els.progress, '');
      say(ev.data.message || 'The question could not be answered. Nothing was changed.', true);
    }
    if (ev.type === 'done' || ev.type === 'failed') poll();
  }

  function showAnswer(d) {
    els.box.hidden = false;
    els.notFound.hidden = d.found !== false;
    els.answer.textContent = d.answer || '';
    els.files.textContent = '';
    const files = Array.isArray(d.files) ? d.files : [];
    for (const f of files) {
      const li = document.createElement('li');
      li.textContent = String(f);
      els.files.append(li);
    }
    els.filesTitle.hidden = files.length === 0;
    els.files.hidden = files.length === 0;
    els.meta.textContent = (d.tokens ? fmtTokens(d.tokens) + ' tokens used. ' : '') + 'Nothing was changed.';
  }
  const fmtTokens = (n) => Number(n).toLocaleString('en-US');

  /** Asks the server what is connected and running, and (re)attaches to a progress stream that started earlier. */
  async function poll() {
    if (els.tab.hidden) return;
    const r = await api('GET', '/ask/repo');
    if (r.status === 401 || r.status === 0) return; // console.js shows the sign-in help
    if (r.status === 404) {
      say('Ask about a project is not available in this mode.', true);
      els.connect.disabled = true;
      els.send.disabled = true;
      return;
    }
    if (!r.ok) return say(problemText(r), true);
    status = r.body;
    drawRepo(status);
    syncControls();
    if (!stream && status.job) follow(status.job.id, 'job', onFetchEvent);
    else if (!stream && status.question) follow(status.question.id, 'question', onAskEvent);
  }

  els.connectForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    say('');
    // The token is read once and the box is emptied at once, before anything is sent: it is never kept in the page.
    const body = { url: els.url.value };
    const typed = els.token.value.trim();
    els.token.value = '';
    if (els.isPrivate.checked) {
      if (!typed) return say('Paste your fine-grained token, or untick "This is a private repository".', true);
      body.token = typed;
    }
    els.connect.disabled = true;
    const r = await api('POST', '/ask/repo', body);
    if (!r.ok) {
      say(problemText(r), true);
      return poll();
    }
    setLine(els.fetchProgress, 'Starting...');
    await poll(); // marks the controls busy and attaches to the stream
  });

  els.refresh.addEventListener('click', async () => {
    say('');
    const body = {};
    const typed = els.refreshToken.value.trim();
    els.refreshToken.value = ''; // emptied at once, like the first token box
    if (typed && !els.refreshTokenRow.hidden) body.token = typed;
    const r = await api('POST', '/ask/repo/refresh', body);
    if (!r.ok) say(problemText(r), true);
    await poll();
  });

  els.remove.addEventListener('click', async () => {
    if (!window.confirm('Remove the downloaded copy of this project? You can connect it again later.')) return;
    say('');
    const r = await api('DELETE', '/ask/repo');
    if (!r.ok) say(problemText(r), true);
    else {
      els.box.hidden = true;
      els.url.value = '';
      els.token.value = '';
      els.isPrivate.checked = false;
      els.tokenRow.hidden = true;
    }
    shown = '';
    await poll();
  });

  els.questionForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    say('');
    els.box.hidden = true;
    els.send.disabled = true;
    const r = await api('POST', '/ask/questions', { question: els.question.value });
    if (!r.ok) {
      say(problemText(r), true);
      return poll();
    }
    setLine(els.progress, 'Starting...');
    await poll();
  });

  els.isPrivate.addEventListener('change', () => { els.tokenRow.hidden = !els.isPrivate.checked; if (!els.isPrivate.checked) els.token.value = ''; });

  els.removeToken.addEventListener('click', async () => {
    if (!window.confirm('Delete the saved token? The downloaded copy stays, but you will need a new token to refresh it.')) return;
    say('');
    const r = await api('DELETE', '/ask/token');
    if (!r.ok) say(problemText(r), true);
    shown = '';
    await poll();
  });

  async function cancelRunning(kind) {
    const id = status && (kind === 'job' ? status.job && status.job.id : status.question && status.question.id);
    if (!id) return;
    const r = await api('POST', '/ask/jobs/' + id + '/cancel');
    if (!r.ok) say(problemText(r), true);
  }
  els.cancel.addEventListener('click', () => cancelRunning('question'));
  els.fetchCancel.addEventListener('click', () => cancelRunning('job'));

  for (const b of document.querySelectorAll('nav button')) {
    if (b.dataset.tab === 'ask') b.addEventListener('click', () => { shown = ''; poll(); });
  }
  setInterval(poll, 3000);
})();
