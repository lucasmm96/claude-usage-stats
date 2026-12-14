// /api/transcript handler logic
//
// The session transcript is stored as one row per exchange in `transcript_pieces`,
// mirroring `log_entries`: the natural key gives idempotency on re-send, and a read
// reassembles the pieces in order.
//
// Why pieces rather than a single document column: Postgres has no in-place
// append, so `content = content || piece` would rewrite the whole value on every
// exchange. One INSERT per exchange keeps both the network payload and the write
// small. The log stores the transcript the same way, so an upload is a copy.

// Upserts a batch of pieces for one session. A batch is what a single hook call
// produced (usually one), or a backlog on the first upload of a long session.
async function writeTranscriptPieces(sql, payload) {
  const { session_id: sessionId, pieces } = payload || {};

  if (typeof sessionId !== 'string' || !sessionId) {
    return { error: 'Invalid payload: missing session_id' };
  }
  if (!Array.isArray(pieces) || pieces.length === 0) {
    return { error: 'Invalid payload: missing pieces' };
  }

  const usable = pieces.filter(
    (p) => p && typeof p.at === 'string' && p.at && typeof p.content === 'string' && p.content
  );
  if (!usable.length) {
    return { error: 'Invalid payload: no piece has both at and content' };
  }

  try {
    // ON CONFLICT replaces instead of COALESCE-ing, unlike the sessions upsert: a
    // piece is content, and re-sending the same (session_id, at) must be able to
    // correct it rather than keep the older text.
    await sql.transaction(
      usable.map((p) => sql`
        INSERT INTO transcript_pieces (session_id, at, content, bytes)
        VALUES (${sessionId}, ${p.at}, ${p.content}, octet_length(${p.content}))
        ON CONFLICT (session_id, at) DO UPDATE SET
          content = EXCLUDED.content,
          bytes   = EXCLUDED.bytes
      `)
    );
    return { ok: true, pieces_upserted: usable.length };
  } catch (error) {
    // The foreign key fails when the session has not reached the database yet.
    // That is the one expected failure, and worth naming: the caller should send
    // the session delta first.
    if (/foreign key/i.test(error.message)) {
      return { error: 'Unknown session: ingest the session before its transcript' };
    }
    return { error: 'Database error: ' + error.message };
  }
}

// Reassembles one session's transcript on demand.
//
// Deliberately per-session, and deliberately not part of GET /api/sessions: that
// endpoint has no pagination, ships every session, and the report polls it every
// 60 s — so a transcript there would be re-downloaded constantly for nothing.
//
// Two shapes, never both at once: the assembled text (what the viewer renders)
// or, with `withPieces`, the rows that make it up (what an export rebuilds the
// local log's transcript array from).
async function readTranscript(sql, sessionId, { withPieces = false } = {}) {
  if (typeof sessionId !== 'string' || !sessionId) {
    return { error: 'Missing session_id' };
  }

  try {
    // include=pieces answers with the rows instead of the assembled document.
    // An export needs the pieces: the joined string cannot be split back into
    // them, and returning both would send the same megabytes twice.
    if (withPieces) {
      const rows = await sql`
        SELECT at, content, COALESCE(bytes, octet_length(content))::int AS bytes
        FROM transcript_pieces
        WHERE session_id = ${sessionId}
        ORDER BY at
      `;
      const pieces = rows.map((r) => ({ at: r.at, content: r.content, bytes: r.bytes }));
      return {
        ok: true,
        session_id: sessionId,
        transcript_pieces: pieces,
        pieces: pieces.length,
        bytes: pieces.reduce((sum, p) => sum + (p.bytes || 0), 0),
        updated_at: pieces.length ? pieces[pieces.length - 1].at : null,
      };
    }

    // chr(10) rather than '' — each piece already ends with a newline, and the
    // blank line separating two blocks lives at that boundary. Joining with
    // nothing would glue the last block of one piece to the first of the next.
    // (chr(10) instead of E'\n' so there is no escape to get wrong inside a JS
    // template literal.)
    const rows = await sql`
      SELECT
        string_agg(content, chr(10) ORDER BY at) AS transcript,
        COUNT(*)::int                            AS pieces,
        COALESCE(SUM(bytes), 0)::int             AS bytes,
        MAX(at)                                  AS updated_at
      FROM transcript_pieces
      WHERE session_id = ${sessionId}
    `;

    const row = rows[0] || {};
    if (!row.transcript) {
      return { ok: true, session_id: sessionId, transcript: null, pieces: 0, bytes: 0 };
    }
    return {
      ok: true,
      session_id: sessionId,
      transcript: row.transcript,
      pieces: row.pieces,
      bytes: row.bytes,
      updated_at: row.updated_at,
    };
  } catch (error) {
    return { error: 'Database error: ' + error.message };
  }
}

module.exports = { writeTranscriptPieces, readTranscript };
