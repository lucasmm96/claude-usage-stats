-- Schema for the claude-usage-stats API.
--
-- Safe to run against a fresh database or an existing one: every statement is
-- idempotent and additive, so it never drops or rewrites data. Run it with
--
--   psql "$DATABASE_URL" -f api/schema.sql
--
-- or paste it into the Neon SQL editor.
--
-- The API also applies this schema on every request (api/lib/db.js, initSchema),
-- which is what makes a fresh deployment work without this file. Keep the two in
-- sync: this file is the readable, runnable form of the same statements.

-- ---------------------------------------------------------------------------
-- sessions — one row per Claude Code session
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS sessions (
  session_id       TEXT PRIMARY KEY,
  session_name     TEXT,
  model            TEXT,
  profile          TEXT,
  started_at       TIMESTAMPTZ,
  last_activity_at TIMESTAMPTZ,
  state            JSONB,          -- the hook's _state, verbatim
  updated_at       TIMESTAMPTZ DEFAULT NOW()
);

-- ---------------------------------------------------------------------------
-- log_entries — one row per exchange (and per compact event)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS log_entries (
  id                 BIGSERIAL PRIMARY KEY,
  session_id         TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
  at                 TIMESTAMPTZ NOT NULL,
  event              TEXT,         -- 'compact', or NULL for an exchange
  input_tokens       INT,
  cache_read_tokens  INT,
  cache_write_tokens INT,
  output_tokens      INT,
  context_pct        INT
);

-- ---------------------------------------------------------------------------
-- transcript_pieces — the session transcript, one row per exchange
--
-- Stored as pieces rather than a single document column on purpose: Postgres has
-- no in-place append, so `content = content || piece` would rewrite the whole
-- value on every exchange. One INSERT per exchange keeps the write small, and the
-- network payload with it (the serverless body limit is 4.5 MB, and a session's
-- transcript runs to megabytes).
--
-- `at` is the same timestamp as the exchange's row in log_entries, so the two
-- tables stay aligned; the unique index gives idempotency on re-send and also
-- serves the ordered read. A read reassembles the pieces with
-- string_agg(content, chr(10) ORDER BY at) — see api/lib/transcript-handler.js.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS transcript_pieces (
  id         BIGSERIAL PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
  at         TIMESTAMPTZ NOT NULL,
  content    TEXT NOT NULL,        -- the rendered Markdown for that exchange
  bytes      INT
);

-- ---------------------------------------------------------------------------
-- Indexes
-- ---------------------------------------------------------------------------
-- Idempotency for log_entries: a re-sent exchange updates instead of duplicating.
CREATE UNIQUE INDEX IF NOT EXISTS idx_log_unique ON log_entries (session_id, at, COALESCE(event, ''));
CREATE INDEX IF NOT EXISTS idx_log_session ON log_entries (session_id, at DESC);
CREATE INDEX IF NOT EXISTS idx_sessions_profile ON sessions (profile) WHERE profile IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_sessions_last_activity ON sessions (last_activity_at DESC);

-- Idempotency for transcript_pieces, and the ordered read.
CREATE UNIQUE INDEX IF NOT EXISTS idx_piece_unique ON transcript_pieces (session_id, at);

-- ---------------------------------------------------------------------------
-- Migrations
--
-- Columns added after the tables above already existed somewhere. `IF NOT
-- EXISTS` makes them no-ops on a database created by this file.
-- ---------------------------------------------------------------------------

-- The model that answered, when it differs from the one requested (router
-- aliases). Absent on rows written before this column existed.
ALTER TABLE log_entries ADD COLUMN IF NOT EXISTS model TEXT;

-- ---------------------------------------------------------------------------
-- Verification — expected: 3 tables, 5 indexes
-- ---------------------------------------------------------------------------
-- SELECT table_name FROM information_schema.tables
--   WHERE table_schema = 'public' ORDER BY table_name;
-- SELECT indexname FROM pg_indexes
--   WHERE schemaname = 'public' ORDER BY indexname;
--
-- Per-session transcript size, and how many sessions have one:
-- SELECT count(DISTINCT session_id) AS sessions,
--        pg_size_pretty(sum(octet_length(content))::bigint) AS transcript_bytes
--   FROM transcript_pieces;
