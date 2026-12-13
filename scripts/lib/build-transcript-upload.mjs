#!/usr/bin/env node
// Builds the payload that uploads a session's transcript pieces to the API.
//
// The transcript lives in the log as an append-only array of pieces, one per
// exchange — the same shape the database keeps in `transcript_pieces`. So the
// upload is a copy of what is already rendered: nothing is re-rendered here, and
// a piece is never sent twice.
//
// Usage:
//   node build-transcript-upload.mjs <log-file> <session-id> <cursor-file> <payload-file>
//
// Writes <payload-file> only when there are pieces the database has not seen, and
// then writes the advanced cursor to <cursor-file>.next. The caller moves that
// into place only after the POST succeeds, so a failed upload is retried rather
// than skipped.

import fs from 'fs';

const [logFile, sessionId, cursorFile, payloadFile] = process.argv.slice(2);
if (!logFile || !sessionId || !cursorFile || !payloadFile) {
  console.error('usage: node build-transcript-upload.mjs <log-file> <session-id> <cursor-file> <payload-file>');
  process.exit(1);
}

// Bound on a single request. A session's first upload can have a whole
// conversation pending, and the serverless request body is capped at 4.5 MB —
// whatever does not fit goes in the next round.
const MAX_PIECES = 20;

const readJson = (file, dflt) => {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return dflt; }
};

const data = readJson(logFile, null);
const sess = data && data.sessions ? data.sessions[sessionId] : null;
if (!sess || !Array.isArray(sess.transcript)) process.exit(0);

const cursor = readJson(cursorFile, {});
const sent = Number(cursor[sessionId]) || 0;

const pending = sess.transcript.slice(sent, sent + MAX_PIECES);
if (!pending.length) process.exit(0);

fs.writeFileSync(cursorFile + '.next', JSON.stringify({ ...cursor, [sessionId]: sent + pending.length }));
fs.writeFileSync(payloadFile, JSON.stringify({ session_id: sessionId, pieces: pending }));
