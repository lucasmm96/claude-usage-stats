#!/usr/bin/env node
// One-shot backfill of the session transcripts that predate the feature.
//
// Claude Code keeps every session's raw JSONL under ~/.claude/projects/. The
// hook only started turning those into transcript pieces recently, so sessions
// from before that have a log in the database and no transcript at all. This
// renders them from the JSONL still on disk, uploads the pieces, and then
// rebuilds the local log as a mirror of the database — so the local file ends
// up holding what the hook would have written had it been recording throughout.
//
// Phases:
//   1. render  — a piece per --max-records records, straight from the JSONL
//   2. upload  — POST /api/transcript for the pieces, /api/ingest for the cursor
//   3. read back — what the database now holds, once, for the three phases below
//   4. rebuild — the local log, merged with the database and carrying the
//                transcripts
//   5. cursor  — the hook's transcript cursor, so nothing is sent twice
//   6. verify  — the database's pieces against what was rendered
//
// Every network call happens before any lock is taken: the hook gives up on the
// log lock after 3 s and writes anyway, so a lock held across a fetch protects
// nothing and only lets the hook through unlocked.
//
// Usage:
//   node report/js/backfill-transcripts.mjs                  # dry run: report only
//   node report/js/backfill-transcripts.mjs --apply          # do it
//   node report/js/backfill-transcripts.mjs --apply --limit 3
//   node report/js/backfill-transcripts.mjs --apply --no-local
//
// Options:
//   --apply            write (default is a dry run that renders and reports)
//   --limit N          stop after N sessions, to try a few before all of them
//   --max-records N    records per piece (default 10, roughly one per exchange)
//   --log PATH         local log (default $CLAUDE_USAGE_STATS_STATE_DIR/sessions.json)
//   --projects PATH    Claude Code's transcript root (default ~/.claude/projects)
//   --no-local         upload only; leave the local log and the cursor alone
//
// Env: API_URL (default https://claude-usage-stats.vercel.app), API_KEY.
// Zero dependencies: node >= 18 (global fetch).

import { readFileSync, writeFileSync, cpSync, readdirSync, statSync, existsSync,
         mkdirSync, rmdirSync, renameSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const HERE = dirname(fileURLToPath(import.meta.url));
const EXPORT_SCRIPT = join(HERE, '..', '..', 'scripts', 'lib', 'export-transcript.mjs');

// ---- arguments ----
const args = new Set(process.argv.slice(2));
const apply = args.has('--apply');
const noLocal = args.has('--no-local');
const flag = (name, dflt) => {
  const i = process.argv.indexOf(name);
  return i > -1 ? process.argv[i + 1] : dflt;
};
const LIMIT = Number(flag('--limit', 0)) || 0;
const MAX_RECORDS = Number(flag('--max-records', 10)) || 10;

// A session whose transcript file was written to in the last few minutes may
// still be streaming: flushing its tail would store a half-finished assistant
// block and move the cursor past it, losing the rest of that response. The hook
// waits five minutes for the same reason.
const FRESH_MS = 5 * 60 * 1000;

// Bound on one POST. The serverless request body is capped at 4.5 MB, and a
// piece is normally a few KB, so this is where a batch is cut.
const MAX_BATCH_BYTES = 2 * 1024 * 1024;

// ---- paths ----
const STATE_DIR = process.env.CLAUDE_USAGE_STATS_STATE_DIR
  || join(homedir(), '.claude', 'claude-usage-stats');
const LOG_FILE = flag('--log', join(STATE_DIR, 'sessions.json'));
const PROJECTS_DIR = flag('--projects', join(homedir(), '.claude', 'projects'));
const CURSOR_FILE = join(STATE_DIR, '.claude-usage-stats-transcript-cursor');
const API_LOCK = join(STATE_DIR, '.claude-usage-stats-api.lock.d');

const API_URL = (process.env.API_URL || 'https://claude-usage-stats.vercel.app').replace(/\/$/, '');
const API_KEY = process.env.API_KEY;

if (!API_KEY) {
  console.error('Error: API_KEY env var required.\nUsage: API_KEY=<key> node report/js/backfill-transcripts.mjs [--apply]');
  process.exit(1);
}

// ---- serialize against the hook ----
// Same mkdir lock the hook takes, and the same 10 s staleness rule. Only ever
// held around a read-merge-write, never across a fetch or a render.
function acquireLock(path, tries) {
  for (let i = 0; i < tries; i++) {
    try {
      mkdirSync(path);
      return () => { try { rmdirSync(path); } catch {} };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try {
        if (Date.now() - statSync(path).mtimeMs > 10000) rmdirSync(path);
      } catch {}
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
  return () => {};
}

// ---- small helpers ----
const readJson = (file, dflt) => {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return dflt; }
};

// Normalizes a database timestamp to the local log's format: UTC 'Z' and three
// millisecond digits. Same job as apiTsToLocal in report/js/api.js.
function toLocalIso(iso) {
  if (!iso) return iso;
  const d = new Date(iso);
  return isNaN(d.getTime()) ? iso : d.toISOString();
}

const fmtBytes = (n) => n >= 1048576 ? (n / 1048576).toFixed(2) + ' MB'
                     : n >= 1024 ? (n / 1024).toFixed(1) + ' KB'
                     : n + ' B';

// The key two log entries share when they are the same exchange, whichever side
// they came from — the database's timestamptz and the hook's ISO string are the
// same instant written differently.
const atKey = (at) => {
  const t = Date.parse(at);
  return Number.isFinite(t) ? String(t) : String(at);
};

// ---- the local JSONL transcripts ----
// Top-level `<session_id>.jsonl` files only. A session directory also holds
// `subagents/agent-*.jsonl`, which the hook deliberately does not capture
// separately (the sidechain records inside the main transcript are captured).
function indexTranscripts(root) {
  const found = new Map();
  if (!existsSync(root)) return found;
  for (const dir of readdirSync(root)) {
    const projectDir = join(root, dir);
    let st;
    try { st = statSync(projectDir); } catch { continue; }
    if (!st.isDirectory()) continue;
    for (const file of readdirSync(projectDir)) {
      if (!file.endsWith('.jsonl')) continue;
      const full = join(projectDir, file);
      try { if (statSync(full).isFile()) found.set(basename(file, '.jsonl'), full); } catch {}
    }
  }
  return found;
}

// ---- the database ----
async function apiFetch(path) {
  const res = await fetch(API_URL + path, { headers: { Authorization: `Bearer ${API_KEY}` } });
  if (res.status === 401) throw new Error('Invalid API key (401)');
  if (!res.ok) throw new Error(`API error: ${res.status} ${res.statusText}`);
  return res.json();
}

async function postJson(path, payload) {
  const res = await fetch(API_URL + path, {
    method: 'POST',
    headers: { Authorization: `Bearer ${API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${path} failed (${res.status}): ${body.error || res.statusText}`);
  return body;
}

// What the database holds for one session: the pieces themselves when the
// deployment answers `include=pieces`, and always their count. An older API
// returns the assembled text plus `pieces`, which is still enough to place the
// hook's cursor — only the local rebuild and the verification need the rows.
async function fetchTranscript(id) {
  const body = await apiFetch(`/api/transcript?include=pieces&session_id=${encodeURIComponent(id)}`);
  const rows = Array.isArray(body.transcript_pieces) ? body.transcript_pieces : null;
  return {
    pieces: rows ? rows.map(p => ({ at: toLocalIso(p.at), content: p.content })) : null,
    count: rows ? rows.length : (typeof body.pieces === 'number' ? body.pieces : null),
  };
}

// ---- rendering ----
// One process for the whole session (`--all-pieces`), which walks the JSONL in
// record-count windows internally. Spawning once per piece instead would be
// minutes of work: every spawn re-reads and re-parses the entire transcript, so
// a 17 MB session would pay its parse cost ~200 times over.
function renderPieces(jsonlPath, startedAt) {
  const stat = statSync(jsonlPath);
  const run = spawnSync(process.execPath, [
    EXPORT_SCRIPT, jsonlPath, '--pieces', '--all-pieces',
    '--from', '0', '--block', '0',
    '--full', '--max-records', String(MAX_RECORDS),
  ], { encoding: 'utf8', maxBuffer: 1024 * 1024 * 1024 });

  if (run.status !== 0) throw new Error('renderer failed: ' + String(run.stderr || '').trim().slice(0, 200));

  let windows;
  try { windows = JSON.parse(run.stdout); } catch { throw new Error('renderer produced unreadable output'); }
  if (!Array.isArray(windows)) throw new Error('renderer produced no piece array');

  const block = Number((String(run.stderr || '').match(/-> (\d+)/) || [])[1]);

  // `at` must rise with each piece: the database orders pieces by `at` to
  // reassemble them, so a timestamp that runs backwards would scramble the
  // transcript. The records' own timestamps do run backwards sometimes (a
  // resumed or sidechained transcript), hence the clamp.
  const base = Date.parse(startedAt);
  let lastAt = Number.isFinite(base) ? base - 1 : 0;
  const pieces = [];

  for (const w of windows) {
    // A window of records that render no block (attachments, snapshots,
    // api-request plumbing) comes back empty. It is dropped rather than stored:
    // a blank piece would add a stray newline where the pieces are joined back
    // into a document, and the endpoint filters it out anyway, which would leave
    // the local array and the database disagreeing on the count.
    if (!w || typeof w.content !== 'string' || !w.content) continue;
    let ms = w.at ? Date.parse(w.at) : NaN;
    if (!Number.isFinite(ms)) ms = lastAt;
    ms = Math.max(ms, lastAt + 1);
    lastAt = ms;
    pieces.push({ at: new Date(ms).toISOString(), content: w.content });
  }

  return { pieces, size: stat.size, mtimeMs: stat.mtimeMs, block };
}

// ---- uploading ----
async function uploadPieces(sessionId, pieces) {
  let sent = 0;
  for (let i = 0; i < pieces.length;) {
    let bytes = 0;
    let j = i;
    while (j < pieces.length && (j === i || bytes + Buffer.byteLength(pieces[j].content) <= MAX_BATCH_BYTES)) {
      bytes += Buffer.byteLength(pieces[j].content);
      j++;
    }
    await postJson('/api/transcript', { session_id: sessionId, pieces: pieces.slice(i, j) });
    sent += j - i;
    i = j;
  }
  return sent;
}

// ---- the local log's shape ----
// Mirrors buildLocalSession in report/js/api.js and the hook's own rebuild
// literal (scripts/claude-usage-stats.sh): same keys, same order. Kept in step
// by hand — that file is a browser script and cannot be imported here.
const SESSION_KEYS = ['session_id', 'session_name', 'profile', 'model', 'started_at', 'last_activity_at'];
const STATE_KEYS = ['total_in', 'total_out', 'last_ctx', 'custom_title', 'title_scan_offset', 'real_model',
                    'transcript_offset', 'transcript_block', 'transcript_checked'];
const ENTRY_KEYS = ['event', 'input_tokens', 'cache_read_tokens', 'cache_write_tokens',
                    'output_tokens', 'context_pct', 'model'];

function canonicalState(st) {
  const out = {};
  for (const k of STATE_KEYS) if (st && k in st) out[k] = st[k];
  return out;
}

function canonicalEntry(e) {
  const out = { at: e.at };
  for (const k of ENTRY_KEYS) if (e[k] != null) out[k] = e[k];
  return out;
}

function canonicalSession(s) {
  const out = {};
  for (const k of SESSION_KEYS) if (k in s) out[k] = s[k];
  out._state = canonicalState(s._state);
  out.log = (s.log || []).map(canonicalEntry);
  if (Array.isArray(s.transcript) && s.transcript.length) {
    out.transcript = s.transcript.map(p => ({ at: p.at, content: p.content }));
  }
  return out;
}

// Union of the two sides' log entries by `at`. The local file and the database
// diverge in both directions — the database kept entries a reset local file
// lost, and a session still running has entries the database has not been sent
// yet — so neither side is a superset. Missing fields are filled in from the
// other side; the local file wins a tie, being the hook's own record.
function mergeLog(localLog, dbLog) {
  const byKey = new Map();
  for (const e of dbLog || []) byKey.set(atKey(e.at), canonicalEntry(e));
  for (const e of localLog || []) {
    const key = atKey(e.at);
    const db = byKey.get(key);
    const out = canonicalEntry(e);
    if (db) for (const k of ENTRY_KEYS) if (out[k] == null && db[k] != null) out[k] = db[k];
    byKey.set(key, out);
  }
  return [...byKey.values()].sort((a, b) => (atKey(a.at) < atKey(b.at) ? -1 : atKey(a.at) > atKey(b.at) ? 1 : 0));
}

// ===========================================================================
// main
// ===========================================================================
console.log(`Log        : ${LOG_FILE}`);
console.log(`Transcripts: ${PROJECTS_DIR}`);
console.log(`API        : ${API_URL}`);
console.log(`Pieces     : ${MAX_RECORDS} records each${LIMIT ? `, limited to ${LIMIT} session(s)` : ''}`);

const dbSessions = (await apiFetch('/api/sessions')).sessions || {};
const localSessions = readJson(LOG_FILE, { sessions: {} }).sessions || {};
const transcripts = indexTranscripts(PROJECTS_DIR);

console.log(`\nDatabase   : ${Object.keys(dbSessions).length} sessions`);
console.log(`Local log  : ${Object.keys(localSessions).length} sessions`);
console.log(`JSONL      : ${transcripts.size} session transcripts on disk`);

// Targets: a session the database knows, whose transcript file is still on
// disk, that has no transcript yet, and that is not still being written to.
// `has_transcript` in the database is the progress marker, so a re-run resumes
// where the last one stopped without a state file of its own.
const now = Date.now();
const targets = [];
let skippedHas = 0, skippedFresh = 0, skippedNoFile = 0;

for (const id of Object.keys(dbSessions)) {
  const file = transcripts.get(id);
  if (!file) { if (!dbSessions[id].has_transcript) skippedNoFile++; continue; }
  if (dbSessions[id].has_transcript) { skippedHas++; continue; }
  let stat;
  try { stat = statSync(file); } catch { skippedNoFile++; continue; }
  if (now - stat.mtimeMs < FRESH_MS) { skippedFresh++; continue; }
  targets.push({ id, file, size: stat.size });
}
targets.sort((a, b) => a.size - b.size);

console.log(`\nAlready have a transcript  : ${skippedHas}`);
console.log(`No transcript file on disk : ${skippedNoFile}`);
console.log(`Still being written        : ${skippedFresh}`);
console.log(`To backfill                : ${targets.length}`);

const queue = LIMIT ? targets.slice(0, LIMIT) : targets;
if (LIMIT && queue.length < targets.length) console.log(`Limited to the ${queue.length} smallest of them.`);

// ---- phase 1: render ----
// The part worth seeing before anything is written, so the dry run does it too
// (a few seconds for every session, one process each).
if (queue.length) console.log(`\nRendering ${queue.length} session(s)…`);
const rendered = new Map();
const failedRender = [];
let totalPieces = 0, totalBytes = 0, largest = 0, largestOf = '';

for (const t of queue) {
  try {
    const startedAt = dbSessions[t.id].started_at || dbSessions[t.id].last_activity_at || '1970-01-01T00:00:00.000Z';
    const r = renderPieces(t.file, startedAt);
    const bytes = r.pieces.reduce((n, p) => n + Buffer.byteLength(p.content), 0);
    const big = r.pieces.reduce((n, p) => Math.max(n, Buffer.byteLength(p.content)), 0);
    if (big > largest) { largest = big; largestOf = t.id; }
    rendered.set(t.id, r);
    totalPieces += r.pieces.length;
    totalBytes += bytes;
    console.log(`  ${t.id.slice(0, 8)}  ${(t.size / 1048576).toFixed(1)} MB jsonl -> ` +
      `${r.pieces.length} pieces, ${(bytes / 1048576).toFixed(2)} MB, ${r.block} blocks`);
  } catch (e) {
    failedRender.push(`${t.id.slice(0, 8)}: ${e.message}`);
    console.log(`  ${t.id.slice(0, 8)}  FAILED: ${e.message}`);
  }
}

if (rendered.size) {
  console.log(`\nTotal: ${totalPieces} pieces, ${(totalBytes / 1048576).toFixed(2)} MB`);
  console.log(`Largest piece: ${fmtBytes(largest)} (${largestOf.slice(0, 8)})` +
    (largest > 4 * 1024 * 1024 ? '  ** over the 4.5 MB request limit — lower --max-records **' : ''));
}

if (!apply) {
  console.log('\nDry run: nothing written. Re-run with --apply.');
  process.exit(failedRender.length ? 1 : 0);
}

// ---- phase 2: upload ----
// A session is only finished when every one of its batches landed: the cursor
// written below claims the whole file is stored, so a half-uploaded session
// must not get one.
if (rendered.size) console.log(`\nUploading…`);
const uploaded = new Map();
const failedUpload = [];

for (const [id, r] of rendered) {
  try {
    const sent = await uploadPieces(id, r.pieces);
    const state = { ...(dbSessions[id]._state || {}) };
    delete state.transcript_src;   // retired key: the hook no longer writes it
    state.transcript_offset = r.size;
    state.transcript_block = r.block;
    state.transcript_checked = `${r.size}:${Math.round(r.mtimeMs)}`;
    // `state` is replaced wholesale by the ingest upsert, hence the spread
    // above; every other column is COALESCEd, so sending only these two keys
    // leaves the session's name, model and log untouched.
    await postJson('/api/ingest', { sessions: { [id]: { session_id: id, _state: state } } });
    uploaded.set(id, sent);
    console.log(`  ${id.slice(0, 8)}  ${sent} pieces, cursor at ${r.size}`);
  } catch (e) {
    failedUpload.push(`${id.slice(0, 8)}: ${e.message}`);
    console.log(`  ${id.slice(0, 8)}  FAILED: ${e.message}`);
  }
}

if (noLocal) {
  console.log(`\n--no-local: ${uploaded.size} session(s) uploaded, local log untouched.`);
  process.exit(failedUpload.length ? 1 : 0);
}

// ---- phase 3: read back what the database holds ----
// One pass, before any lock: the sessions just uploaded plus every session that
// already had a transcript. It feeds the local rebuild, the hook's cursor and
// the verification, so it is fetched once rather than three times.
const wanted = new Set([...uploaded.keys(), ...Object.keys(dbSessions).filter(id => dbSessions[id].has_transcript)]);
console.log(`\nReading back ${wanted.size} transcript(s) from the database…`);
const dbPieces = new Map();   // id -> pieces, when the API can return them
const dbCounts = new Map();   // id -> piece count, whenever it is known
let apiHasPieces = true;
for (const id of wanted) {
  try {
    const info = await fetchTranscript(id);
    if (info.pieces) dbPieces.set(id, info.pieces);
    else apiHasPieces = false;
    if (info.count != null) dbCounts.set(id, info.count);
  } catch (e) {
    console.warn(`  ${id.slice(0, 8)}: ${e.message}`);
  }
}
if (!apiHasPieces) {
  console.warn('\n  This deployment does not answer ?include=pieces — it predates this script.');
  console.warn('  Counts still come back, so the hook cursor is placed correctly, but the local');
  console.warn('  rebuild cannot read a transcript back from the database and the verification is');
  console.warn('  skipped. The uploads above are correct. Deploy api/ and re-run to finish both.');
} else {
  console.log(`  ${dbPieces.size} read`);
}

// ---- phase 4: rebuild the local log ----
// Everything the database holds, not just what this run uploaded: a run that
// died between the POST and the local write would otherwise leave a session
// whose transcript is in the database and absent locally — and, because it now
// counts as has_transcript, it would never be picked up again.
console.log(`\nRebuilding ${LOG_FILE}…`);
const release = acquireLock(LOG_FILE + '.lock.d', 200);
let nextSessions;
try {
  // Re-read under the lock: the snapshot from the top of the run is minutes old,
  // and every hook call in between appended to this file.
  const fresh = readJson(LOG_FILE, { sessions: {} }).sessions || {};

  // Which pieces a session ends up with, in order of authority. The hook's own
  // array first — it can be ahead of the database, since a live session's last
  // pieces may not have been sent yet.
  const piecesFor = (id, local) => {
    if (Array.isArray(local?.transcript) && local.transcript.length) return local.transcript;
    if (rendered.has(id)) return rendered.get(id).pieces;
    return dbPieces.get(id) || null;
  };

  nextSessions = {};
  const seen = new Set();
  for (const [id, s] of Object.entries(dbSessions)) {
    seen.add(id);
    const local = fresh[id];
    // The local file wins wherever it exists: it is the hook's own memory, and
    // its `last_activity_at` drives the hook's idle check on the next call.
    const merged = canonicalSession(local || s);
    merged.log = mergeLog(local?.log, s.log);

    const transcript = piecesFor(id, local);
    if (transcript && transcript.length) merged.transcript = transcript;
    else delete merged.transcript;

    // The cursors are the one thing that must not be left to the local side:
    // without them the hook re-renders the whole file on its next call and
    // appends the duplicate.
    const state = { ...(local?._state || s._state || {}) };
    delete state.transcript_src;
    if (transcript && transcript.length) {
      const r = rendered.get(id);
      if (r) {
        state.transcript_offset = r.size;
        state.transcript_block = r.block;
        state.transcript_checked = `${r.size}:${Math.round(r.mtimeMs)}`;
      } else if (state.transcript_offset == null) {
        // A transcript that came from the database, on a session whose local
        // state predates the cursors. The offset can be recovered from the file
        // (which is what gates the re-render); the block number cannot, without
        // rendering, so numbering restarts on the session's next piece.
        const file = transcripts.get(id);
        if (file) {
          const st = statSync(file);
          state.transcript_offset = st.size;
          state.transcript_checked = `${st.size}:${Math.round(st.mtimeMs)}`;
          console.warn(`  ${id.slice(0, 8)}: no local block cursor — new pieces restart the numbering`);
        }
      }
    }
    merged._state = canonicalState(state);
    nextSessions[id] = merged;
  }

  // A session the database has never seen stays, rather than being dropped.
  for (const [id, s] of Object.entries(fresh)) {
    if (!seen.has(id)) nextSessions[id] = canonicalSession(s);
  }

  const backup = LOG_FILE + '.bak-' + new Date().toISOString().replace(/[:.]/g, '-');
  cpSync(LOG_FILE, backup);
  console.log(`  backup: ${backup}`);

  const out = JSON.stringify({ sessions: nextSessions }, null, 2);
  const tmp = LOG_FILE + '.tmp.' + process.pid;
  writeFileSync(tmp, out);
  renameSync(tmp, LOG_FILE);   // atomic, like the hook's own write
  console.log(`  ${Object.keys(fresh).length} sessions -> ${Object.keys(nextSessions).length}, ` +
    `${(out.length / 1048576).toFixed(1)} MB`);
} finally {
  release();
}

// ---- phase 5: the hook's cursor ----
// The cursor is an index into the local transcript array, and the hook sends
// `transcript[cursor…]`. It is set to how much of that array the DATABASE holds,
// not its length: a live session's array runs ahead of what has been uploaded,
// and using its length would strand those pieces forever.
console.log(`\nUpdating ${CURSOR_FILE}…`);
{
  const releaseApi = acquireLock(API_LOCK, 200);
  try {
    const cursor = readJson(CURSOR_FILE, {});
    let changed = 0;
    for (const [id, local] of Object.entries(nextSessions)) {
      if (!Array.isArray(local?.transcript) || !local.transcript.length) continue;
      // How much of the local array the database holds. Read back when the API
      // can answer; otherwise, for a session this run uploaded, it is what was
      // sent — a target has no transcript before that, so the count starts at
      // zero. Anything else is unknown, and an unknown count must not touch the
      // cursor at all: lowering it only re-sends pieces, but raising it past
      // what is stored strands them for good.
      const known = dbCounts.has(id) ? dbCounts.get(id)
                  : uploaded.has(id) ? uploaded.get(id)
                  : null;
      if (known === null) continue;
      const n = Math.min(local.transcript.length, known);
      if (cursor[id] !== n) { cursor[id] = n; changed++; }
    }
    // The hook's own write pattern: a temporary file moved into place, so a
    // reader never sees a half-written cursor.
    writeFileSync(CURSOR_FILE + '.next', JSON.stringify(cursor));
    renameSync(CURSOR_FILE + '.next', CURSOR_FILE);
    console.log(`  ${changed} session(s) updated`);
  } finally {
    releaseApi();
  }
}

// ---- phase 6: verify ----
console.log(`\nVerifying against the database…`);
let mismatches = 0;
let verified = 0;
for (const [id, r] of rendered) {
  if (!uploaded.has(id)) continue;
  const got = dbPieces.get(id);
  if (!got) continue;   // not readable back; already reported above
  verified++;
  const sameText = got.map(p => p.content).join('\n') === r.pieces.map(p => p.content).join('\n');
  if (got.length !== r.pieces.length || !sameText) {
    mismatches++;
    console.error(`  ${id.slice(0, 8)}: database has ${got.length} pieces, rendered ${r.pieces.length}` +
      (got.length === r.pieces.length ? ' (same count, different text)' : ''));
  }
}

console.log('');
console.log(`Rendered : ${rendered.size}`);
console.log(`Uploaded : ${uploaded.size}`);
console.log(`Verified : ${verified - mismatches}/${verified} match` +
  (verified < uploaded.size ? ` (${uploaded.size - verified} not readable back)` : ''));
if (failedRender.length) console.log(`Render failures: ${failedRender.length} (${failedRender.join('; ')})`);
if (failedUpload.length) console.log(`Upload failures: ${failedUpload.length} (${failedUpload.join('; ')})`);
process.exit(mismatches || failedRender.length || failedUpload.length ? 1 : 0);
