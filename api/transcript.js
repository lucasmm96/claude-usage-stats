// /api/transcript
//
// POST — writes one exchange's slice of a session's transcript (a "piece").
// GET  — reassembles a session's transcript from its pieces, on demand.
//
// Kept out of /api/ingest and /api/sessions on purpose. The transcript is the
// largest thing this app stores (megabytes per session) and it grows on every
// exchange, so it travels on its own endpoint rather than riding the session
// delta — which is posted on every hook call and is capped by the 4.5 MB
// serverless request-body limit. And it is never returned by GET /api/sessions,
// which has no pagination and is polled every 60 s.

const { initDb, initSchema } = require('./lib/db');
const { requireAuth } = require('./lib/auth');
const { handleCors } = require('./lib/cors');
const { writeTranscriptPieces, readTranscript } = require('./lib/transcript-handler');

const handler = handleCors(requireAuth(async (req, res) => {
  try {
    const sql = await initDb();

    // Initialize schema on first use (idempotent)
    await initSchema(sql);

    if (req.method === 'POST') {
      let payload;
      if (typeof req.body === 'string') {
        payload = JSON.parse(req.body);
      } else {
        payload = req.body;
      }

      const startTime = Date.now();
      const result = await writeTranscriptPieces(sql, payload);
      const duration = Date.now() - startTime;

      if (result.error) {
        return res.status(400).json({ error: result.error });
      }

      return res.status(200).json({
        ok: true,
        pieces_upserted: result.pieces_upserted,
        duration_ms: duration,
      });
    }

    if (req.method === 'GET') {
      const { session_id: sessionId } = req.query;

      const startTime = Date.now();
      const result = await readTranscript(sql, sessionId);
      const duration = Date.now() - startTime;

      if (result.error) {
        return res.status(400).json({ error: result.error });
      }

      return res.status(200).json({
        session_id: result.session_id,
        transcript: result.transcript,
        pieces: result.pieces,
        bytes: result.bytes,
        updated_at: result.updated_at,
        _meta: { queried_at: new Date().toISOString(), duration_ms: duration },
      });
    }

    return res.status(405).json({ error: 'Method not allowed' });
  } catch (error) {
    console.error('[transcript] Unhandled error:', error.message);
    res.status(500).json({
      error: 'Internal server error',
      message: error.message,
    });
  }
}));

module.exports = handler;
