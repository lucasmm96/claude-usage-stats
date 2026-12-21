#!/usr/bin/env bash
# tests/run.sh — fixture-based tests for claude-usage-stats.sh
# Usage: bash tests/run.sh
# API tests (T6-T9) require DATABASE_URL to be set; otherwise they are skipped.
# Windows-compatible: no /dev/stdin, no /dev/null for node reads.

set -euo pipefail
REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SCRIPT="$REPO_ROOT/scripts/claude-usage-stats.sh"
PASS=0; FAIL=0; SKIP=0

# On Windows, Git Bash's /tmp is not visible to Node.js (which uses native paths).
# Use Node.js's own tmpdir so both shells and Node.js can access the same files.
NODE_TMPDIR=$(node -e "process.stdout.write(require('os').tmpdir())" 2>/dev/null || echo "/tmp")

pass() { echo "✅ PASS: $1"; PASS=$(( PASS + 1 )); }
fail() { echo "❌ FAIL: $1"; FAIL=$(( FAIL + 1 )); }
skip() { echo "⏭  SKIP: $1"; SKIP=$(( SKIP + 1 )); }

# The script derives LOG_FILE and CACHE_FILE from SCRIPT_DIR (dirname of $0).
# To isolate tests, we copy the script into a temp dir and run it from there.
# That way its state files land in the temp dir and don't pollute the repo.
make_test_env() {
  local tmp
  # Use Node.js tmpdir so paths are resolvable by both Bash and Node.js (Windows-compatible)
  tmp=$(mktemp -d -p "$NODE_TMPDIR" 2>/dev/null || mktemp -d)
  # Convert backslashes to forward slashes (Windows: Node.js accepts both; avoids JSON escaping issues)
  tmp="${tmp//\\//}"
  cp "$SCRIPT" "$tmp/claude-usage-stats.sh"
  # The hook resolves its helper modules from <script dir>/lib, so the copies
  # must keep that shape. Without them the transcript capture and the API delta
  # are skipped in silence and the tests would pass vacuously.
  mkdir -p "$tmp/lib"
  cp "$REPO_ROOT/scripts/lib/export-transcript.mjs" "$tmp/lib/" 2>/dev/null || true
  cp "$REPO_ROOT/scripts/lib/build-api-delta.mjs" "$tmp/lib/" 2>/dev/null || true
  echo "$tmp"
}

run_in_env() {
  local tmp="$1" payload="$2"
  bash "$tmp/claude-usage-stats.sh" <<< "$payload" 2>/dev/null
}

get_sess_model() {
  local tmp="$1" sid="$2"
  node -e "
const d = JSON.parse(require('fs').readFileSync(process.argv[1],'utf8'));
process.stdout.write(d.sessions[process.argv[2]]?.model || '');
" "$tmp/sessions.json" "$sid" 2>/dev/null || echo ""
}

get_entry_model() {
  local tmp="$1" sid="$2" idx="${3:-0}"
  node -e "
const d = JSON.parse(require('fs').readFileSync(process.argv[1],'utf8'));
const log = (d.sessions[process.argv[2]]?.log || []).filter(e => !e.event);
process.stdout.write(log[Number(process.argv[3])]?.model || '');
" "$tmp/sessions.json" "$sid" "$idx" 2>/dev/null || echo ""
}

get_state_field() {
  local tmp="$1" sid="$2" field="$3"
  node -e "
const d = JSON.parse(require('fs').readFileSync(process.argv[1],'utf8'));
const v = d.sessions[process.argv[2]]?._state?.[process.argv[3]];
process.stdout.write(v != null ? String(v) : '');
" "$tmp/sessions.json" "$sid" "$field" 2>/dev/null || echo ""
}

# ---------------------------------------------------------------------------
echo "=== SCRIPT TESTS ==="
# ---------------------------------------------------------------------------

# T1: multi-model transcript — heuristic names, no cache
TMP=$(make_test_env)
TRANSCRIPT="$TMP/session.jsonl"
printf '%s\n' \
  '{"type":"assistant","message":{"model":"nvidia/nemotron-3.5-lightning:free","role":"assistant","content":[]},"requestedModel":"openrouter/free","session_id":"t1"}' \
  '{"type":"assistant","message":{"model":"dots-studio/dots-3-note-preview:free","role":"assistant","content":[]},"requestedModel":"openrouter/free","session_id":"t1"}' \
  '{"type":"assistant","message":{"model":"xingchen-agi/xing4.0-29b-a4b:free","role":"assistant","content":[]},"requestedModel":"openrouter/free","session_id":"t1"}' \
  > "$TRANSCRIPT"
PAYLOAD="{\"session_id\":\"t1\",\"model\":{\"display_name\":\"openrouter/free\"},\"transcript_path\":\"$TRANSCRIPT\",\"context_window\":{\"used_percentage\":42,\"total_input_tokens\":100000,\"total_output_tokens\":5000,\"current_usage\":{\"input_tokens\":10,\"cache_read_input_tokens\":80000,\"cache_creation_input_tokens\":1000,\"output_tokens\":500}}}"
OUT=$(run_in_env "$TMP" "$PAYLOAD")
SM=$(get_sess_model "$TMP" "t1")
EM=$(get_entry_model "$TMP" "t1" "0")
RM=$(get_state_field "$TMP" "t1" "real_model")
if echo "$OUT" | grep -q '(Free)' && echo "$SM" | grep -q '(Free)' && [ "$EM" = "$SM" ] && echo "$RM" | grep -q ':free'; then
  pass "T1: multi-model transcript, heuristic names, (Free) suffix"
else
  fail "T1: OUT='$OUT' sess.model='$SM' entry.model='$EM' real_model='$RM'"
fi
rm -rf "$TMP"

# T2: multi-model transcript + cache present — cache name used
TMP=$(make_test_env)
TRANSCRIPT="$TMP/session.jsonl"
printf '%s\n' \
  '{"type":"assistant","message":{"model":"nvidia/nemotron-3.5-lightning:free","role":"assistant","content":[]},"requestedModel":"openrouter/free","session_id":"t2"}' \
  > "$TRANSCRIPT"
printf '%s' '{"fetched_at":"2026-01-01T00:00:00.000Z","models":{"nvidia/nemotron-3.5-lightning:free":"NVIDIA: Nemotron 3.5 Lightning"}}' \
  > "$TMP/models-cache.json"
PAYLOAD="{\"session_id\":\"t2\",\"model\":{\"display_name\":\"openrouter/free\"},\"transcript_path\":\"$TRANSCRIPT\",\"context_window\":{\"used_percentage\":10,\"total_input_tokens\":5000,\"total_output_tokens\":500,\"current_usage\":{\"input_tokens\":5,\"cache_read_input_tokens\":4000,\"cache_creation_input_tokens\":100,\"output_tokens\":200}}}"
OUT=$(run_in_env "$TMP" "$PAYLOAD")
SM=$(get_sess_model "$TMP" "t2")
if echo "$OUT" | grep -q 'NVIDIA: Nemotron' && echo "$OUT" | grep -q '(Free)' && echo "$SM" | grep -q '(Free)'; then
  pass "T2: cache hit — commercial name from cache with (Free) suffix"
else
  fail "T2: OUT='$OUT' sess.model='$SM'"
fi
rm -rf "$TMP"

# T3: no transcript_path — display_name is preserved, on the session and the entry.
# The entry keeps the payload display_name when no routed slug was scanned
# ("Direct models keep their payload display_name so entry names stay stable" —
# 93d8ca4); that fallback predates the routed-model work.
TMP=$(make_test_env)
PAYLOAD='{"session_id":"t3","model":{"display_name":"Sonnet 4.6"},"context_window":{"used_percentage":10,"total_input_tokens":5000,"total_output_tokens":500,"current_usage":{"input_tokens":5,"cache_read_input_tokens":4000,"cache_creation_input_tokens":100,"output_tokens":200}}}'
OUT=$(run_in_env "$TMP" "$PAYLOAD")
SM=$(get_sess_model "$TMP" "t3")
EM=$(get_entry_model "$TMP" "t3" "0")
if echo "$OUT" | grep -q 'Sonnet 4.6' && [ "$SM" = "Sonnet 4.6" ] && [ "$EM" = "Sonnet 4.6" ]; then
  pass "T3: no transcript — display_name preserved on session and entry"
else
  fail "T3: OUT='$OUT' sess.model='$SM' entry.model='$EM'"
fi
rm -rf "$TMP"

# T4: direct Anthropic model, no transcript — no regression
TMP=$(make_test_env)
PAYLOAD='{"session_id":"t4","model":{"display_name":"claude-sonnet-4-6"},"context_window":{"used_percentage":25,"total_input_tokens":50000,"total_output_tokens":3000,"current_usage":{"input_tokens":3,"cache_read_input_tokens":40000,"cache_creation_input_tokens":500,"output_tokens":300}}}'
OUT=$(run_in_env "$TMP" "$PAYLOAD")
if echo "$OUT" | grep -q 'claude-sonnet-4-6'; then
  pass "T4: direct model, no transcript — no regression"
else
  fail "T4: OUT='$OUT'"
fi
rm -rf "$TMP"

# T5: corrupted cache — falls back to heuristic
TMP=$(make_test_env)
TRANSCRIPT="$TMP/session.jsonl"
printf '%s\n' \
  '{"type":"assistant","message":{"model":"nvidia/nemotron-3.5-lightning:free","role":"assistant","content":[]},"requestedModel":"openrouter/free","session_id":"t5"}' \
  > "$TRANSCRIPT"
printf 'NOT VALID JSON' > "$TMP/models-cache.json"
PAYLOAD="{\"session_id\":\"t5\",\"model\":{\"display_name\":\"openrouter/free\"},\"transcript_path\":\"$TRANSCRIPT\",\"context_window\":{\"used_percentage\":5,\"total_input_tokens\":1000,\"total_output_tokens\":100,\"current_usage\":{\"input_tokens\":1,\"cache_read_input_tokens\":800,\"cache_creation_input_tokens\":50,\"output_tokens\":100}}}"
OUT=$(run_in_env "$TMP" "$PAYLOAD")
if echo "$OUT" | grep -q 'Nemotron' && echo "$OUT" | grep -q '(Free)'; then
  pass "T5: corrupted cache — heuristic fallback works"
else
  fail "T5: OUT='$OUT'"
fi
rm -rf "$TMP"

# T-extra-5: direct Anthropic slug in transcript (no /) — display_name preserved, real_model stays null
TMP=$(make_test_env)
TRANSCRIPT="$TMP/session.jsonl"
printf '%s\n' \
  '{"type":"assistant","message":{"model":"claude-sonnet-4-6","role":"assistant","content":[]},"session_id":"te5"}' \
  > "$TRANSCRIPT"
PAYLOAD="{\"session_id\":\"te5\",\"model\":{\"display_name\":\"Sonnet 4.6\"},\"transcript_path\":\"$TRANSCRIPT\",\"context_window\":{\"used_percentage\":10,\"total_input_tokens\":5000,\"total_output_tokens\":500,\"current_usage\":{\"input_tokens\":5,\"cache_read_input_tokens\":4000,\"cache_creation_input_tokens\":100,\"output_tokens\":200}}}"
OUT=$(run_in_env "$TMP" "$PAYLOAD")
SM=$(get_sess_model "$TMP" "te5")
RM=$(get_state_field "$TMP" "te5" "real_model")
if echo "$OUT" | grep -q 'Sonnet 4.6' && [ "$SM" = "Sonnet 4.6" ] && [ -z "$RM" ]; then
  pass "T-extra-5: direct Anthropic slug in transcript — display_name preserved, real_model=null"
else
  fail "T-extra-5: OUT='$OUT' sess.model='$SM' real_model='$RM'"
fi
rm -rf "$TMP"

# T-extra-1: slug with :beta suffix — no (Free) suffix appended
TMP=$(make_test_env)
TRANSCRIPT="$TMP/session.jsonl"
printf '%s\n' \
  '{"type":"assistant","message":{"model":"x/y-model:beta","role":"assistant","content":[]},"requestedModel":"openrouter/free","session_id":"te1"}' \
  > "$TRANSCRIPT"
PAYLOAD="{\"session_id\":\"te1\",\"model\":{\"display_name\":\"openrouter/free\"},\"transcript_path\":\"$TRANSCRIPT\",\"context_window\":{\"used_percentage\":5,\"total_input_tokens\":1000,\"total_output_tokens\":100,\"current_usage\":{\"input_tokens\":1,\"cache_read_input_tokens\":800,\"cache_creation_input_tokens\":50,\"output_tokens\":100}}}"
OUT=$(run_in_env "$TMP" "$PAYLOAD")
if echo "$OUT" | grep -qi 'y model' && ! echo "$OUT" | grep -q '(Free)'; then
  pass "T-extra-1: :beta slug — no (Free) suffix; :beta stripped by heuristic"
else
  fail "T-extra-1: OUT='$OUT'"
fi
rm -rf "$TMP"

# T-extra-2: cache returns name with compound suffix "free tier" — preserved as-is (known limitation)
TMP=$(make_test_env)
TRANSCRIPT="$TMP/session.jsonl"
printf '%s\n' \
  '{"type":"assistant","message":{"model":"nvidia/nemotron-3.5-lightning:free","role":"assistant","content":[]},"requestedModel":"openrouter/free","session_id":"te2"}' \
  > "$TRANSCRIPT"
printf '%s' '{"fetched_at":"2026-01-01T00:00:00.000Z","models":{"nvidia/nemotron-3.5-lightning:free":"NVIDIA: Nemotron (free tier)"}}' \
  > "$TMP/models-cache.json"
PAYLOAD="{\"session_id\":\"te2\",\"model\":{\"display_name\":\"openrouter/free\"},\"transcript_path\":\"$TRANSCRIPT\",\"context_window\":{\"used_percentage\":5,\"total_input_tokens\":1000,\"total_output_tokens\":100,\"current_usage\":{\"input_tokens\":1,\"cache_read_input_tokens\":800,\"cache_creation_input_tokens\":50,\"output_tokens\":100}}}"
OUT=$(run_in_env "$TMP" "$PAYLOAD")
# "free tier" does not match /[\s(:]+free[)\s]*$/ — the regex requires free at the very end
# optionally followed by ) and/or whitespace, preceded by whitespace/(:
# "free tier" has text after "free", so it won't match; (Free) IS appended
# Document: compound suffixes like "free tier" are not stripped; result will be "NVIDIA: Nemotron (free tier) (Free)"
# This is the known limitation documented in docs/log-format.md
if ! echo "$OUT" | grep -qE '\(Free\).*\(Free\)'; then
  pass "T-extra-2: compound cache suffix 'free tier' — no double (Free); see docs for limitation"
  echo "          NOTE: result='$OUT' — documented: compound suffixes not normalized"
else
  fail "T-extra-2: double (Free) in OUT='$OUT'"
fi
rm -rf "$TMP"

# T-extra-3: applyFreeSuffix idempotence
RESULT=$(node -e "
function applyFreeSuffix(name, isFree) {
  const cleaned = name.replace(/[\s(:]+free[)\s]*\$/i, '').trimEnd();
  return isFree ? cleaned + ' (Free)' : cleaned;
}
const once = applyFreeSuffix('Nemotron 3.5 Lightning (Free)', true);
const twice = applyFreeSuffix(once, true);
const ok = once === 'Nemotron 3.5 Lightning (Free)' && twice === once;
process.stdout.write(ok ? 'ok' : 'fail:once=' + once + ' twice=' + twice);
" 2>/dev/null)
if [ "$RESULT" = "ok" ]; then
  pass "T-extra-3: applyFreeSuffix idempotent"
else
  fail "T-extra-3: $RESULT"
fi

# T-extra-4: Anthropic slug heuristic without cache (cosmetic, documented)
RESULT=$(node -e "
function heuristicName(slug) {
  const base = (slug.split('/')[1] || slug).replace(/:[^:]+\$/, '');
  return base.split('-').map(w => /^\d/.test(w) ? w : w[0].toUpperCase() + w.slice(1)).join(' ');
}
process.stdout.write(heuristicName('anthropic/claude-sonnet-4-5'));
" 2>/dev/null)
if [ "$RESULT" = "Claude Sonnet 4 5" ]; then
  pass "T-extra-4: Anthropic slug heuristic => 'Claude Sonnet 4 5' (cache corrects in production)"
else
  fail "T-extra-4: got '$RESULT'"
fi

# ---------------------------------------------------------------------------
echo ""
echo "=== API TESTS (require DATABASE_URL) ==="
# ---------------------------------------------------------------------------

if [ -z "${DATABASE_URL:-}" ]; then
  skip "T6: initSchema idempotence (DATABASE_URL not set)"
  skip "T7: ingest old payload without model field (DATABASE_URL not set)"
  skip "T8: ingest new payload with model field (DATABASE_URL not set)"
  skip "T9: read returns model field (DATABASE_URL not set)"
else
  API_DIR="$REPO_ROOT/api"

  # T6: initSchema twice — idempotent
  RESULT=$(node --input-type=module << 'JSEOF' 2>/dev/null
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { initDb, initSchema } = require(process.env.API_DIR + '/lib/db.js');
try {
  const sql = await initDb();
  await initSchema(sql);
  await initSchema(sql);
  process.stdout.write('ok');
} catch(e) { process.stdout.write('fail:' + e.message); }
JSEOF
  )
  if [ "$RESULT" = "ok" ]; then
    pass "T6: initSchema idempotent (ran twice, no error)"
  else
    fail "T6: $RESULT"
  fi

  TEST_SID="test-old-$(date +%s)"
  TEST_SID2="test-new-$(date +%s)x"

  # T7: old payload (no model) — NULL
  RESULT=$(API_DIR="$API_DIR" TEST_SID="$TEST_SID" node --input-type=module << 'JSEOF' 2>/dev/null
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { initDb } = require(process.env.API_DIR + '/lib/db.js');
const { ingestSessions } = require(process.env.API_DIR + '/lib/ingest-handler.js');
const sid = process.env.TEST_SID;
try {
  const sql = await initDb();
  const r = await ingestSessions(sql, { sessions: { [sid]: {
    session_id: sid, model: 'Sonnet 4.6',
    started_at: new Date().toISOString(), last_activity_at: new Date().toISOString(),
    log: [{ at: new Date().toISOString(), input_tokens: 1, cache_read_tokens: 0, cache_write_tokens: 100, output_tokens: 10, context_pct: 5 }]
  }}});
  if (!r.ok) { process.stdout.write('fail:' + JSON.stringify(r)); process.exit(0); }
  const rows = await sql`SELECT model FROM log_entries WHERE session_id = ${sid} LIMIT 1`;
  process.stdout.write(rows[0]?.model == null ? 'ok-null' : 'fail:model=' + rows[0]?.model);
} catch(e) { process.stdout.write('fail:' + e.message); }
JSEOF
  )
  if [ "$RESULT" = "ok-null" ]; then
    pass "T7: old payload (no model) inserts NULL — no error"
  else
    fail "T7: $RESULT"
  fi

  # T8: new payload with model
  RESULT=$(API_DIR="$API_DIR" TEST_SID2="$TEST_SID2" node --input-type=module << 'JSEOF' 2>/dev/null
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { initDb } = require(process.env.API_DIR + '/lib/db.js');
const { ingestSessions } = require(process.env.API_DIR + '/lib/ingest-handler.js');
const sid = process.env.TEST_SID2;
try {
  const sql = await initDb();
  const r = await ingestSessions(sql, { sessions: { [sid]: {
    session_id: sid, model: 'Nemotron 3.5 Lightning (Free)',
    started_at: new Date().toISOString(), last_activity_at: new Date().toISOString(),
    log: [{ at: new Date().toISOString(), input_tokens: 1, cache_read_tokens: 0, cache_write_tokens: 100, output_tokens: 10, context_pct: 5, model: 'Nemotron 3.5 Lightning (Free)' }]
  }}});
  if (!r.ok) { process.stdout.write('fail:' + JSON.stringify(r)); process.exit(0); }
  const rows = await sql`SELECT model FROM log_entries WHERE session_id = ${sid} LIMIT 1`;
  process.stdout.write(rows[0]?.model === 'Nemotron 3.5 Lightning (Free)' ? 'ok' : 'fail:model=' + rows[0]?.model);
} catch(e) { process.stdout.write('fail:' + e.message); }
JSEOF
  )
  if [ "$RESULT" = "ok" ]; then
    pass "T8: new payload with model — stored correctly"
  else
    fail "T8: $RESULT"
  fi

  # T9: read returns model field
  RESULT=$(API_DIR="$API_DIR" TEST_SID2="$TEST_SID2" node --input-type=module << 'JSEOF' 2>/dev/null
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { initDb } = require(process.env.API_DIR + '/lib/db.js');
const { readSessions } = require(process.env.API_DIR + '/lib/read-handler.js');
const sid = process.env.TEST_SID2;
try {
  const sql = await initDb();
  const r = await readSessions(sql, {});
  if (!r.ok) { process.stdout.write('fail:' + JSON.stringify(r)); process.exit(0); }
  const sess = Object.values(r.sessions).find(s => s.session_id === sid);
  if (!sess) { process.stdout.write('fail:session not found'); process.exit(0); }
  const entry = (sess.log || []).find(e => !e.event);
  process.stdout.write(entry?.model === 'Nemotron 3.5 Lightning (Free)' ? 'ok' : 'fail:entry.model=' + entry?.model);
} catch(e) { process.stdout.write('fail:' + e.message); }
JSEOF
  )
  if [ "$RESULT" = "ok" ]; then
    pass "T9: read reconstructs model field from log_entries"
  else
    fail "T9: $RESULT"
  fi
fi

# ---------------------------------------------------------------------------
echo ""
echo "=== API SCHEMA TESTS (no database required) ==="
# ---------------------------------------------------------------------------
# api/schema.sql é a forma executável do initSchema em api/lib/db.js. Se os dois
# divergirem, um banco criado de um jeito e um migrado do outro ficam diferentes,
# e nada mais notaria.
if node "$REPO_ROOT/tests/schema-check.mjs" >/dev/null 2>&1; then
  pass "T-S1: api/schema.sql aplica as mesmas statements do db.js"
else
  fail "T-S1: $(node "$REPO_ROOT/tests/schema-check.mjs" 2>&1 | tr '\n' ' ')"
fi

# ---------------------------------------------------------------------------
echo ""
echo "=== REPORT UNIT TESTS (Node.js, no browser) ==="
# ---------------------------------------------------------------------------

REPORT_RESULT=$(node -e "
function entryModelPrice(entry, sessModel, pricing) {
  const key = entry.model || sessModel || '';
  return pricing.prices[key] || pricing._default;
}
function dedupe(log) {
  const out = [];
  for (const e of log) {
    if (e.event) { out.push(e); continue; }
    const prev = [...out].reverse().find(x => !x.event);
    if (prev &&
        prev.input_tokens === e.input_tokens &&
        prev.cache_read_tokens === e.cache_read_tokens &&
        prev.cache_write_tokens === e.cache_write_tokens &&
        prev.output_tokens === e.output_tokens) continue;
    out.push(e);
  }
  return out;
}
function calcCost(sessions, pricingData) {
  let cost = 0;
  for (const s of sessions) {
    for (const e of dedupe(s.log || [])) {
      if (e.event) continue;
      const mp = entryModelPrice(e, s.model, pricingData);
      cost += (e.input_tokens || 0) / 1e6 * mp.input;
      cost += (e.cache_read_tokens || 0) / 1e6 * mp.cacheRead;
      cost += (e.cache_write_tokens || 0) / 1e6 * mp.cacheWrite;
      cost += (e.output_tokens || 0) / 1e6 * mp.output;
    }
  }
  return cost;
}
function getFilteredSessions(sessions, activeModels) {
  if (!activeModels || activeModels.size === 0) return sessions;
  return sessions.filter(s =>
    s.model && activeModels.has(s.model) ||
    (s.log || []).some(e => !e.event && e.model && activeModels.has(e.model))
  );
}

const results = [];

// T10: entry.model null, sess.model fallback for pricing
const p10 = { prices: { 'Sonnet 4.6': { input: 3, cacheRead: 0.3, cacheWrite: 3.75, output: 15 } }, _default: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 } };
const s10 = { model: 'Sonnet 4.6', log: [{ at: 't', input_tokens: 1000, cache_read_tokens: 0, cache_write_tokens: 0, output_tokens: 0, context_pct: 10 }] };
results.push(calcCost([s10], p10) > 0 ? 'T10:PASS' : 'T10:FAIL:cost=0');

// T11: entry.model overrides sess.model for pricing
// Use distinct token counts so dedupe does not collapse the two entries.
const p11 = { prices: { 'Sonnet 4.6': { input: 3, cacheRead: 0.3, cacheWrite: 3.75, output: 15 }, 'Nemotron 3.5 Lightning (Free)': { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 } }, _default: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 } };
const s11 = { model: 'Sonnet 4.6', log: [
  { at: 't1', input_tokens: 500,  cache_read_tokens: 0, cache_write_tokens: 0, output_tokens: 0, context_pct: 10, model: 'Nemotron 3.5 Lightning (Free)' },
  { at: 't2', input_tokens: 1000, cache_read_tokens: 0, cache_write_tokens: 0, output_tokens: 0, context_pct: 11, model: 'Sonnet 4.6' },
]};
// entry 1: Nemotron (free), cost = 0. entry 2: Sonnet 4.6, 1000/1e6*3 = $0.003
const exp11 = 1000 / 1e6 * 3;
const got11 = calcCost([s11], p11);
results.push(Math.abs(got11 - exp11) < 1e-9 ? 'T11:PASS' : 'T11:FAIL:got=' + got11 + ' exp=' + exp11);

// T12: null entry.model, null sessModel, all-zero _default -> returns _default (cost=0, not crash)
const mp12 = entryModelPrice({}, null, { prices: {}, _default: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 } });
results.push(mp12.input === 0 && mp12.output === 0 ? 'T12:PASS' : 'T12:FAIL:mp=' + JSON.stringify(mp12));

// T13: getFilteredSessions matches by entry.model, not sess.model
const sessions13 = [
  { session_id: 's1', model: 'openrouter/free', log: [{ at: 't', input_tokens: 1, cache_read_tokens: 0, cache_write_tokens: 0, output_tokens: 1, context_pct: 5, model: 'Nemotron 3.5 Lightning (Free)' }] },
  { session_id: 's2', model: 'Sonnet 4.6', log: [] },
];
const f13 = getFilteredSessions(sessions13, new Set(['Nemotron 3.5 Lightning (Free)']));
results.push(f13.length === 1 && f13[0].session_id === 's1' ? 'T13:PASS' : 'T13:FAIL:len=' + f13.length);

process.stdout.write(results.join('\n'));
" 2>/dev/null)

while IFS= read -r line; do
  case "$line" in
    T*:PASS*) pass "${line//:PASS/}" ;;
    T*:FAIL*) fail "$line" ;;
  esac
done <<< "$REPORT_RESULT"

# O auto-resync é o único comportamento do report que não dá para fixar
# re-implementando helpers: o que importa é a interação com o motor syncPrices
# de verdade (a guarda _syncing, o marcador gravado ANTES de disparar o sync, e
# o marcador sobrevivendo à migração v2). Por isso este carrega os scripts reais
# do report num contexto vm.
if node "$REPO_ROOT/tests/report-pricing.mjs" >/dev/null 2>&1; then
  pass "T-R1..R7: auto-resync de modelo não precificado (marcador, sync em voo, migração, ordem do load)"
else
  fail "T-R*: $(node "$REPO_ROOT/tests/report-pricing.mjs" 2>&1 | tail -1)"
fi

# ---------------------------------------------------------------------------
echo ""
echo "=== TRANSCRIPT CAPTURE TESTS ==="
# ---------------------------------------------------------------------------
# O hook guarda a transcrição da sessão em `transcript`, um array de peças — uma
# por exchange — na mesma forma do `log` e da tabela `transcript_pieces`. O texto
# é acentuado de propósito: offsets em bytes e em caracteres divergem em UTF-8, e
# é isso que mantém a escrita idempotente.

write_fixture() {
  cat > "$1/fixture.jsonl" <<'FXEOF'
{"type":"custom-title","customTitle":"fixture de teste"}
{"type":"user","message":{"role":"user","content":"primeira pergunta — ação e coração"},"timestamp":"2026-12-12T10:00:00.000Z","promptSource":"typed","cwd":"/tmp/proj","gitBranch":"main","sessionId":"fx-1"}
{"type":"assistant","message":{"role":"assistant","model":"claude-sonnet-5-5","content":[{"type":"text","text":"primeira resposta"}]},"timestamp":"2026-12-12T10:00:05.000Z"}
{"type":"assistant","message":{"role":"assistant","model":"claude-sonnet-5-5","content":[{"type":"tool_use","id":"t1","name":"Read","input":{"file_path":"/tmp/a.txt"}}]},"timestamp":"2026-12-12T10:00:06.000Z"}
{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":"conteudo do arquivo"}]},"timestamp":"2026-12-12T10:00:07.000Z"}
{"type":"system","subtype":"turn_duration","durationMs":1234,"timestamp":"2026-12-12T10:00:08.000Z"}
FXEOF
  return 0
}

# Builds a hook payload; pass 0 as the third argument to omit transcript_path.
transcript_payload() {
  node -e "
const [dir, sid, withPath] = process.argv.slice(1);
const p = { session_id: sid, session_name: 'fx', model: { display_name: 'Test' },
  context_window: { used_percentage: 10, total_input_tokens: 100, total_output_tokens: 5,
    current_usage: { input_tokens: 1, cache_read_input_tokens: 2, cache_creation_input_tokens: 3, output_tokens: 4 } } };
if (withPath === '1') p.transcript_path = dir + '/fixture.jsonl';
process.stdout.write(JSON.stringify(p));
" "$1" "$2" "${3:-1}"
}

# As peças montadas, do jeito que o banco as junta (chr(10) entre elas).
get_transcript() {
  node -e "
const d = JSON.parse(require('fs').readFileSync(process.argv[1],'utf8'));
const s = d.sessions[process.argv[2]];
const t = s && Array.isArray(s.transcript) ? s.transcript : null;
process.stdout.write(t ? t.map(p => p.content).join('\n') : '');
" "$1/sessions.json" "$2" 2>/dev/null || true
}

get_piece_count() {
  node -e "
const d = JSON.parse(require('fs').readFileSync(process.argv[1],'utf8'));
const s = d.sessions[process.argv[2]];
process.stdout.write(String(s && Array.isArray(s.transcript) ? s.transcript.length : 0));
" "$1/sessions.json" "$2" 2>/dev/null || echo 0
}

FX_TMP=$(make_test_env)
write_fixture "$FX_TMP"
FX_PAYLOAD=$(transcript_payload "$FX_TMP" "fx-1")
run_in_env "$FX_TMP" "$FX_PAYLOAD" > /dev/null
FX_TX=$(get_transcript "$FX_TMP" "fx-1")

# T-T1 — a captura acontece, no formato de peças
if [ "$(get_piece_count "$FX_TMP" "fx-1")" = "1" ] \
   && [[ "$FX_TX" == *"· Humano"* && "$FX_TX" == *"· Assistente"* && "$FX_TX" == *"· Resultado"* ]]; then
  pass "T-T1: transcrição capturada em transcript[], com todos os blocos"
else
  fail "T-T1: transcript ausente ou incompleto (${#FX_TX} bytes)"
fi

# T-T2 — fidelidade: as peças montadas são o corpo do documento do exportador
FX_EXPECTED=$(node -e "
const { execFileSync } = require('child_process');
const full = execFileSync(process.execPath, [process.argv[2], process.argv[1], '--full'],
  { encoding: 'utf8', maxBuffer: 64*1024*1024 });
const s = full.indexOf('### 1 '), e = full.lastIndexOf('\n---\n');
process.stdout.write(full.slice(s, e));
" "$FX_TMP/fixture.jsonl" "$REPO_ROOT/scripts/lib/export-transcript.mjs" 2>/dev/null || true)
if [ -n "$FX_EXPECTED" ] && [ "$FX_TX" = "$FX_EXPECTED" ]; then
  pass "T-T2: as peças montadas são idênticas ao corpo do documento do exportador"
else
  fail "T-T2: a montagem difere do documento do exportador"
fi

# T-T3 — idempotência: chamada repetida sem novidade não reescreve o log.
# Também é o teste do offset em bytes: com o cálculo antigo (comprimento de
# string UTF-16) o offset derrapava e o arquivo era reescrito por várias chamadas.
FX_BEFORE=$(md5sum "$FX_TMP/sessions.json" | cut -d' ' -f1)
run_in_env "$FX_TMP" "$FX_PAYLOAD" > /dev/null
FX_AFTER=$(md5sum "$FX_TMP/sessions.json" | cut -d' ' -f1)
if [ "$FX_BEFORE" = "$FX_AFTER" ]; then
  pass "T-T3: chamada repetida não reescreve o log (offset estável em bytes)"
else
  fail "T-T3: o log foi reescrito numa chamada sem conteúdo novo"
fi

# T-T8 — o offset aponta para o fim exato do arquivo, e a numeração avançou
FX_SIZE=$(wc -c < "$FX_TMP/fixture.jsonl" | tr -d ' ')
FX_OFFSET=$(get_state_field "$FX_TMP" "fx-1" "transcript_offset")
FX_BLOCK=$(get_state_field "$FX_TMP" "fx-1" "transcript_block")
if [ "$FX_OFFSET" = "$FX_SIZE" ] && [ "$FX_BLOCK" = "3" ]; then
  pass "T-T8: transcript_offset byte-acurado ($FX_OFFSET) e numeração em $FX_BLOCK"
else
  fail "T-T8: offset=$FX_OFFSET (esperado $FX_SIZE) bloco=$FX_BLOCK (esperado 3)"
fi

# T-T4 — crescimento: registro novo vira uma peça nova
printf '%s\n' '{"type":"user","message":{"role":"user","content":"segunda pergunta"},"timestamp":"2026-12-12T10:05:00.000Z","promptSource":"typed"}' >> "$FX_TMP/fixture.jsonl"
run_in_env "$FX_TMP" "$FX_PAYLOAD" > /dev/null
if [ "$(get_piece_count "$FX_TMP" "fx-1")" = "2" ] \
   && [[ "$(get_transcript "$FX_TMP" "fx-1")" == *"segunda pergunta"* ]]; then
  pass "T-T4: exchange novo acrescenta uma peça, sem refazer as anteriores"
else
  fail "T-T4: peças=$(get_piece_count "$FX_TMP" "fx-1") (esperado 2)"
fi

# T-T5 — arquivo encolhido (outro diretório de projeto): o offset rebobina e o
# conteúdo novo é acrescentado, sem perder o que já estava guardado
cat > "$FX_TMP/fixture.jsonl" <<'FXEOF'
{"type":"user","message":{"role":"user","content":"sessao retomada em outro diretorio"},"timestamp":"2026-12-12T11:00:00.000Z","promptSource":"typed"}
{"type":"system","subtype":"turn_duration","durationMs":1,"timestamp":"2026-12-12T11:00:01.000Z"}
FXEOF
run_in_env "$FX_TMP" "$FX_PAYLOAD" > /dev/null
FX_TX5=$(get_transcript "$FX_TMP" "fx-1")
if [[ "$FX_TX5" == *"sessao retomada em outro diretorio"* && "$FX_TX5" == *"primeira pergunta"* ]]; then
  pass "T-T5: arquivo encolhido rebobina o offset e acrescenta o conteúdo novo"
else
  fail "T-T5: o conteúdo novo não foi lido, ou o anterior se perdeu"
fi

# T-T6 — sem transcript_path: campo ausente e hook não quebra
FX_TMP2=$(make_test_env)
NO_TP_PAYLOAD=$(transcript_payload "$FX_TMP2" "fx-2" 0)
NO_TP_OUT=$(run_in_env "$FX_TMP2" "$NO_TP_PAYLOAD" || true)
if [ "$(get_piece_count "$FX_TMP2" "fx-2")" = "0" ] && [[ "$NO_TP_OUT" == *"Model:"* ]]; then
  pass "T-T6: sem transcript_path o campo fica ausente e a status line sai normal"
else
  fail "T-T6: campo presente sem transcript_path, ou hook não produziu status line"
fi

# T-T7 — o delta da API não carrega a transcrição
node "$REPO_ROOT/scripts/lib/build-api-delta.mjs" "$FX_TMP/sessions.json" "$FX_TMP/nao-existe" "$FX_TMP/delta.json" 2>/dev/null || true
if [ -f "$FX_TMP/delta.json" ] \
   && ! grep -q '"transcript"' "$FX_TMP/delta.json" \
   && grep -q "\"fx-1\"" "$FX_TMP/delta.json"; then
  pass "T-T7: o delta da API exclui transcript e mantém a sessão"
else
  fail "T-T7: o delta da API vazou a transcrição ou perdeu a sessão"
fi

# ---------------------------------------------------------------------------
echo ""
echo "=== TRANSCRIPT UPLOAD TESTS ==="
# ---------------------------------------------------------------------------
# A transcrição sobe em peças: o renderizador emite só os blocos novos, sem
# cabeçalho e sem censo, e o cursor só avança depois de um POST bem-sucedido.

UPD_TMP=$(make_test_env)
UPD_FX="$UPD_TMP/pieces.jsonl"
cat > "$UPD_FX" <<'FXEOF'
{"type":"custom-title","customTitle":"pecas"}
{"type":"user","message":{"role":"user","content":"pergunta um"},"timestamp":"2026-12-13T10:00:00.000Z","promptSource":"typed","sessionId":"u1"}
{"type":"assistant","message":{"role":"assistant","model":"m","content":[{"type":"text","text":"resposta um"}]},"timestamp":"2026-12-13T10:00:05.000Z"}
{"type":"user","message":{"role":"user","content":"pergunta dois"},"timestamp":"2026-12-13T10:01:00.000Z","promptSource":"typed"}
{"type":"assistant","message":{"role":"assistant","model":"m","content":[{"type":"text","text":"resposta dois"}]},"timestamp":"2026-12-13T10:01:05.000Z"}
FXEOF

# T-U1 — a resposta final fica retida (pode ainda estar em streaming) e a peça
# seguinte a emite, sem sobreposição nem buraco.
node "$REPO_ROOT/scripts/lib/export-transcript.mjs" "$UPD_FX" --pieces --from 0 --block 0 --full \
  2>"$UPD_TMP/r1" >"$UPD_TMP/p1" || true
UPD_TO=$(sed -n 's/.*to: \([0-9]*\).*/\1/p' "$UPD_TMP/r1")
UPD_BK=$(sed -n 's/.*blocks: [0-9]* -> \([0-9]*\).*/\1/p' "$UPD_TMP/r1")
if grep -q "tail held back" "$UPD_TMP/r1" && [ "$UPD_BK" = "3" ] && ! grep -q "resposta dois" "$UPD_TMP/p1"; then
  pass "T-U1: peça retém o bloco de assistente da cauda (parou no bloco $UPD_BK)"
else
  fail "T-U1: a cauda não foi retida como esperado (blocos=$UPD_BK)"
fi

# T-U2 — a montagem das peças reproduz exatamente o corpo do documento inteiro
node "$REPO_ROOT/scripts/lib/export-transcript.mjs" "$UPD_FX" --pieces --from "$UPD_TO" --block "$UPD_BK" --full --flush-tail \
  2>"$UPD_TMP/r2" >"$UPD_TMP/p2" || true
node "$REPO_ROOT/scripts/lib/export-transcript.mjs" "$UPD_FX" --full 2>/dev/null >"$UPD_TMP/full.md"
# O banco junta as peças com chr(10); é o que este nó faz aqui.
UPD_OK=$(node -e "
const fs=require('fs'), d=process.argv[1];
const p1=fs.readFileSync(d+'/p1','utf8'), p2=fs.readFileSync(d+'/p2','utf8');
const assembled=[p1,p2].join('\n');
const full=fs.readFileSync(d+'/full.md','utf8');
const s=full.indexOf('### 1 '), e=full.lastIndexOf('\n---\n');
process.stdout.write(assembled === full.slice(s,e) ? 'yes' : 'no');
" "$UPD_TMP" 2>/dev/null || echo no)
if [ "$UPD_OK" = "yes" ]; then
  pass "T-U2: as peças remontam exatamente o corpo do documento"
else
  fail "T-U2: a montagem das peças difere do documento inteiro"
fi

# T-U3 — o construtor envia as peças que ainda não subiram, e para depois disso
node -e "
const fs=require('fs');
fs.writeFileSync(process.argv[1]+'/sessions.json', JSON.stringify({sessions:{u1:{
  session_id:'u1', last_activity_at:'2026-12-13T10:02:00.000Z',
  transcript:[{at:'2026-12-13T10:00:00.000Z',content:'### 1 · 10:00:00 · Humano\n\num\n'},
              {at:'2026-12-13T10:01:00.000Z',content:'### 2 · 10:01:00 · Assistente\n\ndois\n'}],
  log:[{at:'2026-12-13T10:02:00.000Z',input_tokens:1}]}}}));
" "$UPD_TMP"
node "$REPO_ROOT/scripts/lib/build-transcript-upload.mjs" "$UPD_TMP/sessions.json" u1 "$UPD_TMP/cursor" "$UPD_TMP/payload.json" 2>/dev/null || true
UPD_N=$(node -e "const p=JSON.parse(require('fs').readFileSync(process.argv[1]+'/payload.json','utf8'));process.stdout.write(String(p.pieces.length))" "$UPD_TMP" 2>/dev/null || echo 0)
mv -f "$UPD_TMP/cursor.next" "$UPD_TMP/cursor" 2>/dev/null || true
rm -f "$UPD_TMP/payload.json"
node "$REPO_ROOT/scripts/lib/build-transcript-upload.mjs" "$UPD_TMP/sessions.json" u1 "$UPD_TMP/cursor" "$UPD_TMP/payload.json" 2>/dev/null || true
UPD_AGAIN=$([ -f "$UPD_TMP/payload.json" ] && echo yes || echo no)
if [ "$UPD_N" = "2" ] && [ "$UPD_AGAIN" = "no" ]; then
  pass "T-U3: o construtor envia as 2 peças pendentes e depois para"
else
  fail "T-U3: peças=$UPD_N reenvio=$UPD_AGAIN"
fi

# T-U4 — depois do cursor avançado, só a peça nova é enviada
node -e "
const fs=require('fs');
const d=JSON.parse(fs.readFileSync(process.argv[1]+'/sessions.json','utf8'));
d.sessions.u1.transcript.push({at:'2026-12-13T10:03:00.000Z',content:'### 3 · 10:03:00 · Humano\n\ntres\n'});
fs.writeFileSync(process.argv[1]+'/sessions.json', JSON.stringify(d));
" "$UPD_TMP"
node "$REPO_ROOT/scripts/lib/build-transcript-upload.mjs" "$UPD_TMP/sessions.json" u1 "$UPD_TMP/cursor" "$UPD_TMP/payload.json" 2>/dev/null || true
UPD_LAST=$(node -e "const p=JSON.parse(require('fs').readFileSync(process.argv[1]+'/payload.json','utf8'));process.stdout.write(p.pieces.length+'|'+p.pieces[0].at)" "$UPD_TMP" 2>/dev/null || echo "0|")
if [ "$UPD_LAST" = "1|2026-12-13T10:03:00.000Z" ]; then
  pass "T-U4: só a peça nova é enviada, com o 'at' dela"
else
  fail "T-U4: payload inesperado ($UPD_LAST)"
fi

# ---------------------------------------------------------------------------
echo ""
echo "=== TRANSCRIPT PIECE SPLITTING TESTS ==="
# ---------------------------------------------------------------------------
# Fatiar uma sessão inteira em peças (--max-records) exige que o corte caia onde
# o renderizador faria flush de um run de assistente — num registro `user` ou
# `system`. Um registro ignorado no meio (mode, attachment, api-request) NÃO é
# fronteira: parar nele emitiria o run aqui e de novo na peça seguinte, dois
# blocos onde o documento tem um, e as peças deixariam de remontar o documento.
# O primeiro registro não tem timestamp de propósito — é o que acontece em todo
# arquivo real (mode, custom-title, last-prompt) e é o caso que o `at` precisa
# pular.

SPL_TMP=$(make_test_env)
SPL_FX="$SPL_TMP/split.jsonl"
cat > "$SPL_FX" <<'FXEOF'
{"type":"custom-title","customTitle":"sem timestamp"}
{"type":"assistant","message":{"role":"assistant","model":"m","content":[{"type":"text","text":"parte A"}]},"timestamp":"2026-12-13T10:00:00.000Z"}
{"type":"mode","mode":"x"}
{"type":"assistant","message":{"role":"assistant","model":"m","content":[{"type":"text","text":"parte B"}]},"timestamp":"2026-12-13T10:00:05.000Z"}
{"type":"user","message":{"role":"user","content":"pergunta"},"timestamp":"2026-12-13T10:00:10.000Z","promptSource":"typed"}
{"type":"assistant","message":{"role":"assistant","model":"m","content":[{"type":"text","text":"resposta"}]},"timestamp":"2026-12-13T10:00:15.000Z"}
FXEOF

# T-U5 — o corte não parte o run: a peça leva "parte A" e "parte B" num bloco só.
node "$REPO_ROOT/scripts/lib/export-transcript.mjs" "$SPL_FX" --pieces --from 0 --block 0 \
  --full --flush-tail --max-records 1 2>"$SPL_TMP/r5" >"$SPL_TMP/s5" || true
SPL_BLOCKS=$(grep -c '^### ' "$SPL_TMP/s5" 2>/dev/null || echo 0)
if [ "$SPL_BLOCKS" = "1" ] && grep -q "parte B" "$SPL_TMP/s5"; then
  pass "T-U5: --max-records não corta no meio de um run de assistente"
else
  fail "T-U5: o run foi partido (blocos=$SPL_BLOCKS, parte B: $(grep -c 'parte B' "$SPL_TMP/s5" 2>/dev/null || echo 0))"
fi

# T-U6 — o `at` reportado é o do primeiro registro DATADO, não o do primeiro
node "$REPO_ROOT/scripts/lib/export-transcript.mjs" "$SPL_FX" --pieces --from 0 --block 0 \
  --full --flush-tail --max-records 1 2>"$SPL_TMP/r6" >/dev/null || true
if grep -q "at: 2026-12-13T10:00:00.000Z" "$SPL_TMP/r6"; then
  pass "T-U6: a peça reporta o primeiro registro datado como 'at'"
else
  fail "T-U6: 'at' errado ou ausente ($(sed -n 's/.*\(at: [^ |]*\).*/\1/p' "$SPL_TMP/r6"))"
fi

# T-U7 — --all-pieces monta exatamente o corpo do documento inteiro
node "$REPO_ROOT/scripts/lib/export-transcript.mjs" "$SPL_FX" --pieces --all-pieces \
  --from 0 --block 0 --full --max-records 1 2>/dev/null >"$SPL_TMP/all.json" || true
node "$REPO_ROOT/scripts/lib/export-transcript.mjs" "$SPL_FX" --full 2>/dev/null >"$SPL_TMP/full.md"
SPL_OK=$(node -e "
const fs=require('fs'), d=process.argv[1];
let pieces; try { pieces=JSON.parse(fs.readFileSync(d+'/all.json','utf8')); } catch { process.stdout.write('no'); process.exit(0); }
const assembled=pieces.map(p=>p.content).join('\n');
const full=fs.readFileSync(d+'/full.md','utf8');
const s=full.indexOf('### 1 '), e=full.lastIndexOf('\n---\n');
process.stdout.write(assembled===full.slice(s,e)?'yes':'no');
" "$SPL_TMP" 2>/dev/null || echo no)
if [ "$SPL_OK" = "yes" ]; then
  pass "T-U7: --all-pieces remonta exatamente o corpo do documento"
else
  fail "T-U7: a montagem de --all-pieces difere do documento"
fi

# T-U8 — readTranscript: com include=pieces devolve as peças, sem ele o texto
UPD_API=$(node -e "
const { readTranscript } = require(process.argv[1] + '/api/lib/transcript-handler.js');
const rows=[{at:'2026-12-13T10:00:00.000Z',content:'a\n',bytes:2},
            {at:'2026-12-13T10:01:00.000Z',content:'b\n',bytes:2}];
const sql=()=>Promise.resolve(rows);
(async()=>{
  const p=await readTranscript(sql,'s1',{withPieces:true});
  const t=await readTranscript(sql,'s1');
  const piecesOk = Array.isArray(p.transcript_pieces) && p.transcript_pieces.length===2 &&
                   p.pieces===2 && p.bytes===4 && !('transcript' in p);
  const textOk = 'transcript' in t && !('transcript_pieces' in t);
  process.stdout.write(piecesOk && textOk ? 'ok' : 'no');
})().catch(()=>process.stdout.write('no'));
" "$REPO_ROOT" 2>/dev/null || echo no)
if [ "$UPD_API" = "ok" ]; then
  pass "T-U8: include=pieces devolve as peças; sem ele, o texto montado"
else
  fail "T-U8: readTranscript não separou os dois modos ($UPD_API)"
fi

# T-U9 — o backfill recusa rodar sem API_KEY, antes de tocar em qualquer coisa
# `|| true`: o script sai com 1 de propósito aqui, e o run.sh roda com pipefail.
UPD_GUARD=$(env -u API_KEY -u API_URL node "$REPO_ROOT/report/js/backfill-transcripts.mjs" 2>&1 | head -1 || true)
case "$UPD_GUARD" in
  *"API_KEY env var required"*) pass "T-U9: o backfill exige API_KEY antes de escrever" ;;
  *) fail "T-U9: o backfill não guardou contra API_KEY ausente ($UPD_GUARD)" ;;
esac

# ---------------------------------------------------------------------------
echo ""
echo "=== DESIGN STATIC CHECKS (advisory) ==="
# Advisory by design: never increments FAIL or blocks the suite.
if node "$REPO_ROOT/tests/design-check.mjs" --static; then
  echo "ℹ️  design checks completed (advisory)"
else
  echo "⚠️  design checks could not complete (advisory)"
fi

# ---------------------------------------------------------------------------
echo ""
echo "=== SUMMARY ==="
echo "Passed: $PASS  Failed: $FAIL  Skipped: $SKIP"
[ "$FAIL" -eq 0 ] && exit 0 || exit 1
