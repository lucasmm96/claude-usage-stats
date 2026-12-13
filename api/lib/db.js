// Neon serverless client initialization
// Uses HTTP pooling for optimal performance in serverless environments

const { neon } = require('@neondatabase/serverless');

let sqlInstance = null;

async function initDb() {
  if (sqlInstance) return sqlInstance;

  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error('DATABASE_URL environment variable not set');
  }

  sqlInstance = neon(databaseUrl, { arrayMode: false });
  return sqlInstance;
}

// Schema initialization (idempotent) — separate queries for compatibility.
//
// This runs on every request, which is what makes a fresh deployment work with no
// manual step. `api/schema.sql` is the same statements in runnable form, for
// applying them by hand; keep the two in sync (a test compares them).
async function initSchema(sql) {
  await sql`CREATE TABLE IF NOT EXISTS sessions (
    session_id TEXT PRIMARY KEY,
    session_name TEXT,
    model TEXT,
    profile TEXT,
    started_at TIMESTAMPTZ,
    last_activity_at TIMESTAMPTZ,
    state JSONB,
    updated_at TIMESTAMPTZ DEFAULT NOW()
  )`;

  await sql`CREATE TABLE IF NOT EXISTS log_entries (
    id BIGSERIAL PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
    at TIMESTAMPTZ NOT NULL,
    event TEXT,
    input_tokens INT,
    cache_read_tokens INT,
    cache_write_tokens INT,
    output_tokens INT,
    context_pct INT
  )`;

  await sql`CREATE UNIQUE INDEX IF NOT EXISTS idx_log_unique ON log_entries (session_id, at, COALESCE(event, ''))`;
  await sql`CREATE INDEX IF NOT EXISTS idx_log_session ON log_entries (session_id, at DESC)`;
  await sql`CREATE INDEX IF NOT EXISTS idx_sessions_profile ON sessions (profile) WHERE profile IS NOT NULL`;
  await sql`CREATE INDEX IF NOT EXISTS idx_sessions_last_activity ON sessions (last_activity_at DESC)`;

  // Migration: add model column to log_entries (idempotent)
  await sql`ALTER TABLE log_entries ADD COLUMN IF NOT EXISTS model TEXT`;

  // Session transcript, one row per exchange. Stored as pieces rather than a
  // single document so appending an exchange is a small INSERT: Postgres has no
  // in-place append, so `content = content || piece` would rewrite the whole
  // value every time. Mirrors log_entries — the natural key gives idempotency,
  // and a read reassembles with string_agg(... ORDER BY at).
  //
  // `at` is the same timestamp as the exchange's row in log_entries, so the two
  // tables stay aligned. The unique index also serves the ordered read, so no
  // separate index on (session_id, at) is needed.
  await sql`CREATE TABLE IF NOT EXISTS transcript_pieces (
    id BIGSERIAL PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
    at TIMESTAMPTZ NOT NULL,
    content TEXT NOT NULL,
    bytes INT
  )`;

  await sql`CREATE UNIQUE INDEX IF NOT EXISTS idx_piece_unique ON transcript_pieces (session_id, at)`;
}

module.exports = { initDb, initSchema };
