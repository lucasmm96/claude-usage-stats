// ---- Database / API loader ----

async function fetchFromApi(apiUrl, apiKey) {
  // Empty apiUrl = same-origin (report and API on the same Vercel deployment)
  const base = (apiUrl || '').replace(/\/$/, '');
  const url = base + '/api/sessions';
  const res = await fetch(url, {
    headers: { 'Authorization': `Bearer ${apiKey}` }
  });
  if (res.status === 401) throw new Error('Invalid API key (401 Unauthorized)');
  if (res.status === 403) throw new Error('Access denied (403 Forbidden)');
  if (res.status === 404) throw new Error('API endpoint not found (404) — check API URL');
  if (!res.ok) throw new Error(`API error: ${res.status} ${res.statusText}`);
  return res.text();
}

// Fetches one session's transcript. Unlike the session list — which ships every
// session and is polled every minute — this is megabytes, so it is asked for
// only when someone opens the viewer. Returns '' when the session has no pieces.
async function fetchTranscript(sessionId) {
  const apiUrl = localStorage.getItem(LS_API_URL) || '';
  const apiKey = localStorage.getItem(LS_API_KEY) || '';
  if (!apiKey) throw new Error('No API key configured for the Database source');

  const base = (apiUrl || '').replace(/\/$/, '');
  const url = base + '/api/transcript?session_id=' + encodeURIComponent(sessionId);
  const res = await fetch(url, { headers: { 'Authorization': `Bearer ${apiKey}` } });
  if (res.status === 401) throw new Error('Invalid API key (401 Unauthorized)');
  if (res.status === 403) throw new Error('Access denied (403 Forbidden)');
  if (res.status === 404) throw new Error('Transcript endpoint not found (404) — the API may need redeploying');
  if (!res.ok) throw new Error(`API error: ${res.status} ${res.statusText}`);

  const data = await res.json();
  return data && typeof data.transcript === 'string' ? data.transcript : '';
}

// Fetches one session's transcript as the pieces that make it up, for the
// export. Deliberately separate from fetchTranscript: the viewer renders the
// assembled text, while a rebuild of the local log needs the pieces themselves
// — asking the endpoint for both would send the same megabytes twice.
async function fetchTranscriptPieces(apiUrl, apiKey, sessionId) {
  const base = (apiUrl || '').replace(/\/$/, '');
  const url = base + '/api/transcript?include=pieces&session_id=' + encodeURIComponent(sessionId);
  const res = await fetch(url, { headers: { 'Authorization': `Bearer ${apiKey}` } });
  if (!res.ok) throw new Error(`API error: ${res.status} ${res.statusText}`);

  const data = await res.json();
  const pieces = data && Array.isArray(data.transcript_pieces) ? data.transcript_pieces : [];
  // Same `at` normalization the rest of the export applies, so the file this
  // writes is in the hook's timestamp format.
  return pieces.map(p => ({ at: apiTsToLocal(p.at), content: p.content }));
}

async function tryAutoLoadApi() {
  let apiUrl, apiKey;
  try {
    apiUrl = localStorage.getItem(LS_API_URL) || '';
    apiKey = localStorage.getItem(LS_API_KEY);
  } catch(e) { return; }
  if (!apiKey) return; // apiUrl is optional: empty = same-origin
  updateApiButton(true);
  try {
    const text = await fetchFromApi(apiUrl, apiKey);
    loadJson(text, { type: 'api', apiUrl, apiKey });
  } catch(e) {
    updateApiButton(false);
    console.warn('Auto-load from API failed:', e.message);
  }
}

// ---- Modal ----
let _apiModalTrigger = null;
function openApiModal() {
  let apiUrl = '', apiKey = '';
  try {
    apiUrl = localStorage.getItem(LS_API_URL) || '';
    apiKey = localStorage.getItem(LS_API_KEY) || '';
  } catch(e) {}
  _apiModalTrigger = document.activeElement;
  document.getElementById('a-url').value = apiUrl;
  document.getElementById('a-key').value = apiKey;
  document.getElementById('api-modal-status').textContent = '';
  document.getElementById('api-modal-status').className = '';
  document.getElementById('api-clear-btn').style.display = apiKey ? 'inline-flex' : 'none';
  document.getElementById('api-export-btn').disabled = !apiKey;
  document.getElementById('api-modal-overlay').classList.add('open');
  document.getElementById('a-url').focus();
}

function closeApiModal() {
  document.getElementById('api-modal-overlay').classList.remove('open');
  if (_apiModalTrigger && document.contains(_apiModalTrigger)) _apiModalTrigger.focus();
  _apiModalTrigger = null;
}

function toggleApiKey() {
  const el = document.getElementById('a-key');
  const btn = document.getElementById('api-key-toggle');
  if (el.type === 'password') { el.type = 'text'; btn.textContent = 'Hide'; }
  else { el.type = 'password'; btn.textContent = 'Show'; }
}

async function connectApi() {
  const apiUrl = document.getElementById('a-url').value.trim();
  const apiKey  = document.getElementById('a-key').value.trim();
  const btn     = document.getElementById('api-connect-btn');

  if (!apiKey) { setApiModalStatus('err', 'API Key is required.'); return; }

  btn.textContent = 'Connecting…';
  btn.disabled = true;
  setApiModalStatus('', '');

  try {
    const text = await fetchFromApi(apiUrl, apiKey);
    try {
      localStorage.setItem(LS_API_URL, apiUrl);
      localStorage.setItem(LS_API_KEY, apiKey);
    } catch(e) {}
    setApiModalStatus('ok', 'Connected to database');
    document.getElementById('api-clear-btn').style.display = 'inline-flex';
    document.getElementById('api-export-btn').disabled = false;
    updateApiButton(true);
    loadJson(text, { type: 'api', apiUrl, apiKey });
    setTimeout(closeApiModal, 800);
  } catch(e) {
    setApiModalStatus('err', e.message);
  } finally {
    btn.textContent = 'Connect';
    btn.disabled = false;
  }
}

function clearApiCredentials() {
  if (!confirm('Remove saved API credentials from this browser?')) return;
  try {
    localStorage.removeItem(LS_API_URL);
    localStorage.removeItem(LS_API_KEY);
  } catch(e) {}
  document.getElementById('a-url').value = '';
  document.getElementById('a-key').value = '';
  document.getElementById('api-clear-btn').style.display = 'none';
  document.getElementById('api-export-btn').disabled = true;
  updateApiButton(false);
  setApiModalStatus('ok', 'Credentials cleared.');
}

// ---- Export ----

// Normalizes a database timestamp to the local log format: UTC 'Z' suffix and
// exactly three millisecond digits (Postgres trims trailing zeros, e.g.
// "...34.5+00:00" comes back as "...34.500Z").
function apiTsToLocal(iso) {
  if (!iso) return iso;
  const d = new Date(iso);
  if (isNaN(d.getTime())) return iso; // unparseable: keep as-is
  return d.toISOString();
}

// Rebuilds a session in the exact shape and key order the hook script writes
// locally (docs/log-format.md): session_name, profile, model, started_at,
// last_activity_at, _state (present keys only), log entries with `at` first,
// then `transcript` last. Null-valued keys from the read-handler are preserved
// as explicit nulls.
//
// The transcript is passed in rather than read off `s`: the session list carries
// only the has_transcript flag, and the pieces are fetched per session.
function buildLocalSession(s, transcript) {
  const st = s._state || {};
  const out = { session_id: s.session_id };
  if ('session_name' in s) out.session_name = s.session_name;
  if ('profile' in s) out.profile = s.profile;
  if ('model' in s) out.model = s.model;
  if ('started_at' in s) out.started_at = apiTsToLocal(s.started_at);
  if ('last_activity_at' in s) out.last_activity_at = apiTsToLocal(s.last_activity_at);
  // _state: only the keys the database has, in the hook script's write order.
  // The three transcript cursors belong here as much as the rest — without them
  // a restored local file re-renders the whole transcript on the session's next
  // hook call. Old sessions predate them, and `transcript_src` is a retired key
  // the hook no longer writes, so it is dropped rather than round-tripped.
  out._state = {};
  for (const k of ['total_in', 'total_out', 'last_ctx', 'custom_title', 'title_scan_offset', 'real_model',
                   'transcript_offset', 'transcript_block', 'transcript_checked']) {
    if (k in st) out._state[k] = st[k];
  }
  out.log = (s.log || []).map(e => {
    const entry = { at: apiTsToLocal(e.at) };
    if (e.event) entry.event = e.event;
    if (e.input_tokens != null) entry.input_tokens = e.input_tokens;
    if (e.cache_read_tokens != null) entry.cache_read_tokens = e.cache_read_tokens;
    if (e.cache_write_tokens != null) entry.cache_write_tokens = e.cache_write_tokens;
    if (e.output_tokens != null) entry.output_tokens = e.output_tokens;
    if (e.context_pct != null) entry.context_pct = e.context_pct;
    if (e.model != null) entry.model = e.model;
    return entry;
  });
  // Last, exactly where the hook writes it, so a session this rebuilds differs
  // from a hook-written one only by what is genuinely absent.
  if (Array.isArray(transcript) && transcript.length) out.transcript = transcript;
  return out;
}

async function exportApiData() {
  let apiUrl = '', apiKey = null;
  try {
    apiUrl = localStorage.getItem(LS_API_URL) || '';
    apiKey = localStorage.getItem(LS_API_KEY);
  } catch(e) {}
  const btn = document.getElementById('api-export-btn');
  if (!btn) return;
  if (!apiKey) { setApiModalStatus('err', 'Save your API key first.'); return; }
  const prevLabel = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Exporting…';
  setApiModalStatus('', '');
  try {
    const text = await fetchFromApi(apiUrl, apiKey);
    const data = JSON.parse(text);
    if (!data || data.error || !data.sessions) {
      throw new Error(data && data.error ? data.error : 'Unexpected API response');
    }
    // The local log keeps sessions in creation order (started_at ascending);
    // the API returns them last_activity_at DESC, so sort to match the local
    // file layout before building the export.
    const ordered = Object.entries(data.sessions).sort((a, b) => {
      const ta = a[1].started_at || '';
      const tb = b[1].started_at || '';
      return ta < tb ? -1 : ta > tb ? 1 : 0;
    });

    // The transcript is the largest thing this app stores and the session list
    // carries only a flag for it, so it is fetched one session at a time.
    // Sequential on purpose: a burst of multi-megabyte requests is how a
    // serverless function runs out of memory, and this is a button someone
    // presses once.
    const withTranscript = ordered.filter(([, s]) => s.has_transcript === true);
    const transcripts = {};
    let failed = 0;
    for (let i = 0; i < withTranscript.length; i++) {
      const id = withTranscript[i][0];
      setApiModalStatus('', `Fetching transcripts… ${i + 1}/${withTranscript.length}`);
      try {
        transcripts[id] = await fetchTranscriptPieces(apiUrl, apiKey, id);
      } catch(e) {
        // One unreadable transcript must not cost the whole export; the status
        // line reports the count at the end.
        failed++;
        console.warn('Export: could not fetch the transcript of', id, e.message);
      }
    }

    const sessions = {};
    for (const [id, s] of ordered) sessions[id] = buildLocalSession(s, transcripts[id]);
    const out = JSON.stringify({ sessions }, null, 2);
    const date = new Date().toISOString().slice(0, 10);
    const blob = new Blob([out], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `claude-usage-stats-export-${date}.json`;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 0);
    setApiModalStatus(failed ? 'err' : 'ok',
      `Exported ${Object.keys(sessions).length} sessions, ` +
      `${withTranscript.length - failed}/${withTranscript.length} transcripts ` +
      `(${(out.length / 1048576).toFixed(2)} MB)` +
      (failed ? ` — ${failed} transcript(s) could not be fetched` : ''));
  } catch(e) {
    setApiModalStatus('err', 'Export failed: ' + e.message);
  } finally {
    btn.disabled = false;
    btn.textContent = prevLabel;
  }
}

function setApiModalStatus(type, msg) {
  const el = document.getElementById('api-modal-status');
  el.textContent = msg;
  el.className = type;
}

function updateApiButton(connected) {
  const btn = document.getElementById('api-btn');
  if (!btn) return;
  if (connected) {
    btn.innerHTML = ICONS.database + 'Database' + ICONS.check;
    btn.classList.add('btn-connected');
  } else {
    btn.innerHTML = ICONS.database + 'Database';
    btn.classList.remove('btn-connected');
  }
}
