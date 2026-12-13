#!/usr/bin/env bash
# CLAUDE_USAGE_STATS_STATE_DIR lets a launcher keep logs/config outside the clone.
SCRIPT_DIR="${CLAUDE_USAGE_STATS_STATE_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)}"
input=$(cat)
PPID_FALLBACK="$PPID"

: "${BACKUP_REPO:=}"
: "${BACKUP_BRANCH:=main}"
: "${BACKUP_FILE:=sessions.json}"
: "${BACKUP_PUSH_INTERVAL:=60}"
: "${API_URL:=}"
: "${API_KEY:=}"

LOG_FILE="$SCRIPT_DIR/sessions.json"
CACHE_FILE="$SCRIPT_DIR/models-cache.json"

# The helper modules ship with this script, in lib/ — not in the state dir, which
# CLAUDE_USAGE_STATS_STATE_DIR may relocate. Empty means "capture unavailable".
HOOK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
EXPORT_SCRIPT="$HOOK_DIR/lib/export-transcript.mjs"
[ -f "$EXPORT_SCRIPT" ] || EXPORT_SCRIPT=""

# --- Serialize the log read-modify-write across concurrent hook calls ---
# mkdir is atomic. Wait up to 3s for the lock, then proceed unlocked so the status line never hangs.
LOG_LOCK="$LOG_FILE.lock.d"
_lock_acquired=""
_i=0
while [ "$_i" -lt 60 ]; do
  if mkdir "$LOG_LOCK" 2>/dev/null; then _lock_acquired=1; break; fi
  _lock_age=$(( $(date +%s) - $(date -r "$LOG_LOCK" +%s 2>/dev/null || echo 0) ))
  [ "$_lock_age" -gt 10 ] && { rmdir "$LOG_LOCK" 2>/dev/null; continue; }
  sleep 0.05
  _i=$((_i + 1))
done
trap '[ -n "$_lock_acquired" ] && rmdir "$LOG_LOCK" 2>/dev/null' EXIT

result=$(node - "$input" "$LOG_FILE" "$PPID_FALLBACK" "${CLAUDE_USAGE_PROFILE:-}" "$CACHE_FILE" "$EXPORT_SCRIPT" 2>/dev/null << 'JSEOF'
const fs = require('fs');
const [,, rawInput, logFile, ppidFallback, profileArg, cacheFilePath, exportScript] = process.argv;

let d = {};
try { d = JSON.parse(rawInput); } catch(e) {}

const sessionId      = d.session_id                             ?? ppidFallback;
const sessionName    = d.session_name                           ?? null;
const transcriptPath = d.transcript_path                        ?? null;
const profile        = (profileArg && profileArg.trim())        ? profileArg.trim() : null;
const model          = d.model?.display_name                    ?? 'Unknown';
const payloadModelId = (d.model && typeof d.model.id === 'string') ? d.model.id : null;
const used_pct       = d.context_window?.used_percentage        ?? 0;
const total_in       = d.context_window?.total_input_tokens     ?? 0;
const total_out      = d.context_window?.total_output_tokens    ?? 0;
const usage          = d.context_window?.current_usage          ?? {};
const nowIso         = new Date().toISOString();

const input_tokens       = usage.input_tokens                ?? 0;
const cache_read_tokens  = usage.cache_read_input_tokens     ?? 0;
const cache_write_tokens = usage.cache_creation_input_tokens ?? 0;
const output_tokens      = usage.output_tokens               ?? 0;
const exchange_total     = input_tokens + cache_read_tokens + cache_write_tokens + output_tokens;

// Sanity ceiling for transcript capture: rendering is done inline by the status
// line, so an absurd transcript is skipped rather than allowed to stall it.
const MAX_TRANSCRIPT_BYTES = 64 * 1024 * 1024;

// How long a session must be quiet before its trailing assistant block is
// appended. Until then that block could still be growing.
const TRANSCRIPT_IDLE_MS = 5 * 60 * 1000;

let rawLog = '';
let data = { sessions: {} };
try { rawLog = fs.readFileSync(logFile, 'utf8'); data = JSON.parse(rawLog); } catch(e) {}
if (!data.sessions) data.sessions = {};

let sess = data.sessions[sessionId] ?? {
  session_id: sessionId,
  session_name: sessionName,
  profile,
  model,
  started_at: nowIso,
  last_activity_at: nowIso,
  _state: { total_in: 0, total_out: 0, last_ctx: 0, custom_title: null, title_scan_offset: 0,
            transcript_offset: 0, transcript_block: 0, transcript_checked: null },
  log: []
};

const st       = sess._state ?? {};
const prev_in  = st.total_in  ?? 0;
const prev_out = st.total_out ?? 0;
const last_ctx = st.last_ctx  ?? 0;

// --- Read custom-title and real model from JSONL transcript (incremental, only new bytes) ---
let custom_title       = st.custom_title       ?? null;
let title_scan_offset  = st.title_scan_offset  ?? 0;
let real_model         = st.real_model         ?? null; // slug, e.g. "nvidia/nemotron-3.5-lightning:free"
if (real_model && !real_model.includes('/')) real_model = null; // clear stale direct-Anthropic slug
let freshRealModel     = false; // true only when the scan below re-read the slug from new transcript bytes

if (transcriptPath) {
  try {
    const stat = fs.statSync(transcriptPath);
    const fileSize = stat.size;
    // Transcript shrunk → new file created for this resume; reset scan state and stale model slug.
    if (fileSize < title_scan_offset) {
      title_scan_offset = 0;
      real_model = null;
    }
    if (fileSize > title_scan_offset) {
      const readFrom = Math.max(0, title_scan_offset - 100); // slight overlap to avoid partial-line issues
      const buf = Buffer.alloc(fileSize - readFrom);
      const fd = fs.openSync(transcriptPath, 'r');
      fs.readSync(fd, buf, 0, buf.length, readFrom);
      fs.closeSync(fd);
      const text = buf.toString('utf8');
      const lines = text.split('\n');
      const lastIdx = lines.length - 1;

      // Parses one JSONL line; returns false when the line is incomplete or invalid.
      const scanLine = (line) => {
        const t = line.trim();
        if (!t) return true;
        try {
          const entry = JSON.parse(t);
          if (entry.type === 'custom-title' && entry.customTitle) {
            custom_title = entry.customTitle;
          }
          if (entry.type === 'assistant' && entry.message?.model && entry.message.model.includes('/')) {
            real_model = entry.message.model;
            freshRealModel = true;
          }
          return true;
        } catch(e) {
          return false;
        }
      };

      for (let i = 0; i < lastIdx; i++) scanLine(lines[i]);

      // Final line has no trailing newline: parse it when complete, otherwise re-read it next run.
      const lastLine     = lines[lastIdx] ?? '';
      const lastLineDone = lastLine.trim() !== '' && scanLine(lastLine);

      // Byte offsets, not UTF-16 string indices: readFrom and fileSize are byte
      // positions, and for non-ASCII text (this log is full of Portuguese) the
      // two diverge — the old string-length form let the offset drift, forcing
      // several extra whole-log rewrites per session before it settled. 0x0A
      // never occurs inside a multi-byte UTF-8 sequence, so a byte index into
      // the buffer is exact.
      const prevOffset = title_scan_offset;
      const lastNlByte = buf.lastIndexOf(0x0A);
      title_scan_offset = readFrom + (
        lastLineDone ? buf.length
        : lastNlByte >= 0 ? lastNlByte + 1
        : prevOffset - readFrom // nothing consumable yet: keep the previous offset
      );
    }
  } catch(e) {}
}

// --- Session transcript, appended one piece per exchange ---
// Stored as an array of pieces, like `log`: an exchange appends the blocks it
// produced, so the cost of an exchange is the size of the new blocks rather than
// the size of the whole conversation. That is also the shape the database stores
// (transcript_pieces), so uploading needs no re-rendering.
//
// A piece is only appended once it is complete. The renderer buffers assistant
// records until a record of another type arrives, so a trailing assistant block
// can still grow while a response streams; it is held back until either a later
// record closes it or the session has been quiet long enough to be sure.
let transcript        = Array.isArray(sess.transcript) ? sess.transcript : [];
let transcript_offset = st.transcript_offset ?? 0; // byte offset consumed so far
let transcript_block  = st.transcript_block  ?? 0; // block number reached
let transcript_checked = st.transcript_checked ?? null; // "<size>:<mtimeMs>" last examined
if (transcriptPath && exportScript) {
  try {
    const ts      = fs.statSync(transcriptPath);
    // A smaller file is a different transcript — a --resume that landed in
    // another project directory. Rewind so its records get read; the block
    // counter keeps going, so the assembled document stays coherent.
    if (ts.size < transcript_offset) { transcript_offset = 0; transcript_checked = null; }
    const gate    = ts.size + ':' + Math.round(ts.mtimeMs);
    const idle    = Date.now() - Date.parse(sess.last_activity_at ?? nowIso) >= TRANSCRIPT_IDLE_MS;
    const pending = ts.size > transcript_offset; // a held-back tail is waiting
    if (ts.size <= MAX_TRANSCRIPT_BYTES && (gate !== transcript_checked || (idle && pending))) {
      const run = require('child_process').spawnSync(
        process.execPath,
        [exportScript, transcriptPath, '--pieces',
         '--from', String(transcript_offset), '--block', String(transcript_block),
         '--full', ...(idle ? ['--flush-tail'] : [])],
        // maxBuffer defaults to 1 MiB; a piece is small, but a backlog on the
        // first run of a long session is not, and ENOBUFS fails silently.
        { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }
      );
      if (run.status === 0 && (run.stdout || '').trim()) {
        transcript.push({ at: nowIso, content: run.stdout });
        const to = Number((String(run.stderr || '').match(/to: (\d+)/) || [])[1]);
        const bk = Number((String(run.stderr || '').match(/blocks: \d+ -> (\d+)/) || [])[1]);
        if (Number.isFinite(to)) transcript_offset = to;
        if (Number.isFinite(bk)) transcript_block  = bk;
      }
      transcript_checked = gate;
    }
  } catch(e) { /* keep what is already stored — never drop it on a transient error */ }
}

// Payload display_name is authoritative for the current exchange; a slug is
// only trusted when this call re-scanned it from new transcript bytes. Clear
// a stale slug from _state so a model switch — or a resume with a different
// default model — shows the model that actually answered, not the last one.
if (!freshRealModel && d.model && d.model.display_name) real_model = null;

// --- Resolve commercial name from slug ---

// Converts a slug to a readable name without network.
// "nvidia/nemotron-3.5-lightning:free" -> "Nemotron 3.5 Lightning"
function heuristicName(slug) {
  const base = (slug.split('/')[1] || slug).replace(/:[^:]+$/, '');
  return base.split('-').map(w => /^\d/.test(w) ? w : w[0].toUpperCase() + w.slice(1)).join(' ');
}

// Ensures canonical "(Free)" suffix when slug ends with ":free".
// Strips any existing free-related suffix before (re)appending.
// isFree is derived from the original slug, not from the name.
function applyFreeSuffix(name, isFree) {
  const cleaned = name.replace(/[\s(:]+free[)\s]*$/i, '').trimEnd();
  return isFree ? cleaned + ' (Free)' : cleaned;
}

// True when the freshly-scanned transcript slug plausibly denotes the model the
// payload requested. Exact equality when the payload carries model.id;
// otherwise normalized containment ("Sonnet 4.6" vs "anthropic/claude-sonnet-4-6").
// Direct models keep their payload display_name so entry names stay stable;
// only router aliases (where requested != answered) get the routed model's name.
function sameModel(slug, payloadName, payloadId) {
  if (payloadId && typeof payloadId === 'string') return slug === payloadId;
  if (!slug) return true;
  const base = (slug.split('/')[1] || slug).replace(/:[^:]+$/, '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const name = String(payloadName || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!base || !name) return false;
  return name.includes(base) || base.includes(name);
}

let modelCacheMap = {};
try {
  const raw = JSON.parse(fs.readFileSync(cacheFilePath, 'utf8'));
  modelCacheMap = raw.models || {};
} catch(e) {}

const isFree = real_model ? real_model.endsWith(':free') : false;
const baseName = real_model
  ? (modelCacheMap[real_model] || heuristicName(real_model))
  : model; // fallback: display_name from payload (e.g. "Sonnet 4.6"), left untouched
const displayModel = real_model ? applyFreeSuffix(baseName, isFree) : baseName;

// Entry model: the ROUTED model when a fresh transcript slug differs from what
// was requested (router aliases like "openrouter/free"); otherwise the payload
// display_name. Fallback keeps the old behavior when no fresh slug was scanned.
const entryModel = (freshRealModel && real_model && !sameModel(real_model, model, payloadModelId))
  ? displayModel
  : (d.model && d.model.display_name ? d.model.display_name : null);

// Payload session_name is live (reflects a rename immediately); scanned title is the fallback.
const effectiveName = sessionName ?? custom_title;

const is_compact = (total_in + total_out) < (prev_in + prev_out) && (prev_in + prev_out) > 0;
let hadActivity = false;

if (is_compact) {
  sess.log.push({ at: nowIso, event: 'compact', context_pct: used_pct });
  hadActivity = true;
} else if (exchange_total > 0) {
  const last = [...sess.log].reverse().find(e => !e.event);
  const is_dup = last &&
    last.input_tokens       === input_tokens &&
    last.cache_read_tokens  === cache_read_tokens &&
    last.cache_write_tokens === cache_write_tokens &&
    last.output_tokens      === output_tokens;
  if (!is_dup) {
    sess.log.push({
      at: nowIso, input_tokens, cache_read_tokens, cache_write_tokens, output_tokens, context_pct: used_pct,
      ...(entryModel ? { model: entryModel } : {}),
    });
    hadActivity = true;
  }
}

const nameChanged    = !!effectiveName && effectiveName !== sess.session_name;
const modelChanged   = sess.model !== displayModel;
const profileChanged = profile !== null && sess.profile !== profile;

sess._state = { total_in, total_out, last_ctx: used_pct > 0 ? used_pct : last_ctx, custom_title, title_scan_offset, real_model,
                transcript_offset, transcript_block, transcript_checked };
if (profile !== null) sess.profile = profile;
sess.model = displayModel;
// Periodic status line refreshes are not activity: only touch last_activity_at on real changes.
if (hadActivity || nameChanged || modelChanged || profileChanged || !sess.last_activity_at) sess.last_activity_at = nowIso;
if (effectiveName) sess.session_name = effectiveName;
// Canonical field order (docs/log-format.md): rebuild the session object so
// profile/model sit between session_name and started_at even for sessions
// created by older script versions that appended those keys after `log`.
data.sessions[sessionId] = {
  session_id: sess.session_id,
  session_name: sess.session_name,
  profile: sess.profile,
  model: sess.model,
  started_at: sess.started_at,
  last_activity_at: sess.last_activity_at,
  _state: sess._state,
  log: sess.log,
  // Last, so a session written by an older version differs only by this suffix.
  // Omitted (not empty) when there is no transcript, like a per-entry `model`.
  ...(transcript.length ? { transcript } : {}),
};

const outLog = JSON.stringify(data, null, 2);
if (outLog !== rawLog) {
  const tmpLog = logFile + '.tmp.' + process.pid;
  try {
    fs.writeFileSync(tmpLog, outLog);
    fs.renameSync(tmpLog, logFile); // atomic replace: concurrent readers never see a partial file
  } catch(e) {
    try { fs.writeFileSync(logFile, outLog); } catch(e2) {}
    try { fs.unlinkSync(tmpLog); } catch(e2) {}
  }
}

const session_total = sess.log
  .filter(e => !e.event)
  .reduce((s, e) => s + (e.input_tokens ?? 0) + (e.cache_read_tokens ?? 0) + (e.cache_write_tokens ?? 0) + (e.output_tokens ?? 0), 0);

const display_ctx   = used_pct === 0 && last_ctx > 0 ? last_ctx : used_pct;
const ctx_was_stale = used_pct === 0 && last_ctx > 0;
const tok_k         = session_total >= 1e9 ? (session_total / 1e9).toFixed(1) + 'B'
                    : session_total >= 1e6 ? (session_total / 1e6).toFixed(1) + 'M'
                    : session_total >= 1e3 ? (session_total / 1e3).toFixed(1) + 'k'
                    : String(session_total);
const ctx_int       = Math.round(display_ctx);
const ctx_color     = display_ctx >= 80 ? '31' : display_ctx >= 60 ? '33' : '32';
const ctx_suffix    = ctx_was_stale ? '~' : '%';

// Two fields past the status line's five: the background transcript upload needs
// the session and its transcript path, and re-deriving them in bash would mean a
// second Node process on every call.
process.stdout.write([displayModel, ctx_int, ctx_color, ctx_suffix, tok_k, sessionId, transcriptPath ?? ''].join('\t'));
JSEOF
)
[ -n "$_lock_acquired" ] && rmdir "$LOG_LOCK" 2>/dev/null

IFS=$'\t' read -r model ctx_int ctx_color ctx_suffix tok_k sess_id transcript_path <<< "$result"
[ -z "$model" ] && { model="Unknown"; ctx_int=0; ctx_color=32; ctx_suffix="%"; tok_k="0"; }

# --- Background backup (if configured) ---
if [ -n "$BACKUP_REPO" ] && [ -d "$BACKUP_REPO/.git" ]; then
  (
    _BKLOCK="$BACKUP_REPO/.claude-usage-stats.lock.d"
    if [ -d "$_BKLOCK" ]; then
      _AGE=$(( $(date +%s) - $(date -r "$_BKLOCK" +%s 2>/dev/null || echo 0) ))
      [ "$_AGE" -lt 120 ] && exit 0
      rmdir "$_BKLOCK" 2>/dev/null
    fi
    mkdir "$_BKLOCK" 2>/dev/null || exit 0
    cp "$LOG_FILE" "$BACKUP_REPO/$BACKUP_FILE"
    cd "$BACKUP_REPO" || { rmdir "$_BKLOCK" 2>/dev/null; exit 1; }
    git add "$BACKUP_FILE"
    if ! git diff --cached --quiet; then
      git commit -m "auto: $(date -u +%Y-%m-%dT%H:%M:%SZ)" --quiet
      NOW=$(date +%s)
      LAST=$(cat .last_push 2>/dev/null || echo 0)
      if [ $(( NOW - LAST )) -gt "$BACKUP_PUSH_INTERVAL" ]; then
        git push origin "$BACKUP_BRANCH" --quiet 2>/dev/null && echo "$NOW" > .last_push
      fi
    fi
    rmdir "$_BKLOCK" 2>/dev/null
  ) &>/dev/null &
fi

# --- Background API upload (if configured) ---
if [ -n "$API_URL" ] && [ -n "$API_KEY" ]; then
  (
    _APILOCK="$SCRIPT_DIR/.claude-usage-stats-api.lock.d"
    if [ -d "$_APILOCK" ]; then
      _AGE=$(( $(date +%s) - $(date -r "$_APILOCK" +%s 2>/dev/null || echo 0) ))
      [ "$_AGE" -lt 120 ] && exit 0
      rmdir "$_APILOCK" 2>/dev/null
    fi
    mkdir "$_APILOCK" 2>/dev/null || exit 0
    _CURSOR_FILE="$SCRIPT_DIR/.claude-usage-stats-api-cursor"
    _DELTA_FILE="$SCRIPT_DIR/.claude-usage-stats-api-delta.json"
    # Strips `transcript` on the way out — see scripts/lib/build-api-delta.mjs.
    node "$HOOK_DIR/lib/build-api-delta.mjs" "$LOG_FILE" "$_CURSOR_FILE" "$_DELTA_FILE"
    curl -s --fail-with-body \
      -X POST "$API_URL/api/ingest" \
      -H "Authorization: Bearer $API_KEY" \
      -H "Content-Type: application/json" \
      --data-binary @"$_DELTA_FILE" \
      >/dev/null 2>&1 && date -u +%Y-%m-%dT%H:%M:%SZ > "$_CURSOR_FILE"
    rm -f "$_DELTA_FILE"

    # Transcript pieces travel on their own endpoint and their own cursor. The
    # session delta is posted on every call; a piece exists only when an exchange
    # produced new blocks, and it is orders of magnitude larger — so it cannot
    # ride the delta, which is capped by the 4.5 MB body limit.
    if [ -n "$sess_id" ]; then
      _TCURSOR="$SCRIPT_DIR/.claude-usage-stats-transcript-cursor"
      _TPAYLOAD="$SCRIPT_DIR/.claude-usage-stats-transcript-payload.json"
      rm -f "$_TPAYLOAD" "$_TCURSOR.next"
      node "$HOOK_DIR/lib/build-transcript-upload.mjs" \
        "$LOG_FILE" "$sess_id" "$_TCURSOR" "$_TPAYLOAD" 2>/dev/null
      if [ -f "$_TPAYLOAD" ]; then
        # The cursor advances only on success, exactly like the delta cursor: a
        # failed piece is rebuilt and re-sent, not skipped.
        curl -s --fail-with-body \
          -X POST "$API_URL/api/transcript" \
          -H "Authorization: Bearer $API_KEY" \
          -H "Content-Type: application/json" \
          --data-binary @"$_TPAYLOAD" \
          >/dev/null 2>&1 && mv -f "$_TCURSOR.next" "$_TCURSOR"
      fi
      rm -f "$_TPAYLOAD" "$_TCURSOR.next"
    fi

    rmdir "$_APILOCK" 2>/dev/null
  ) &
fi

# --- Background model cache refresh (if curl available, TTL 24h) ---
if command -v curl >/dev/null 2>&1; then
  (
    _MCACHE="$CACHE_FILE"
    _MLOCK="$SCRIPT_DIR/.claude-usage-stats-models.lock.d"
    if [ -f "$_MCACHE" ]; then
      _AGE=$(( $(date +%s) - $(date -r "$_MCACHE" +%s 2>/dev/null || echo 0) ))
      [ "$_AGE" -lt 86400 ] && exit 0
    fi
    mkdir "$_MLOCK" 2>/dev/null || exit 0
    _TMP="$SCRIPT_DIR/.claude-usage-stats-models-tmp.$$.json"
    curl -sf --max-time 10 --connect-timeout 5 \
      "https://openrouter.ai/api/v1/models" -o "$_TMP" 2>/dev/null
    if [ -f "$_TMP" ]; then
      node -e "
const fs = require('fs');
const [,,src,dst] = process.argv;
try {
  const raw = JSON.parse(fs.readFileSync(src, 'utf8'));
  const models = {};
  for (const m of raw.data || []) { if (m.id && m.name) models[m.id] = m.name; }
  fs.writeFileSync(dst + '.tmp', JSON.stringify({ fetched_at: new Date().toISOString(), models }));
  fs.renameSync(dst + '.tmp', dst);
} catch(e) {}
" - "$_TMP" "$_MCACHE" 2>/dev/null
      rm -f "$_TMP"
    fi
    rmdir "$_MLOCK" 2>/dev/null
  ) &>/dev/null &
fi

CYAN='\033[36m'
RESET='\033[0m'
MAGENTA='\033[35m'

printf "Model: ${CYAN}%s${RESET} | Context: \033[%sm%s%s\033[0m | Tokens: ${MAGENTA}%s${RESET}\n" \
    "$model" "$ctx_color" "$ctx_int" "$ctx_suffix" "$tok_k"
