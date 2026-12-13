#!/usr/bin/env node
// Builds the session delta that the hook POSTs to /api/ingest.
//
// The session transcript is deliberately stripped: it runs to megabytes per
// session, and the serverless request-body limit is 4.5 MB. Shipping it here
// would make the ingest fail — and the hook only advances its cursor on success,
// so it would retry the same oversized payload forever, silently. It travels on
// its own endpoint (POST /api/transcript), one exchange at a time.
//
// Usage: node build-api-delta.mjs <log-file> <cursor-file> <out-file>

import fs from 'fs';

const [logFile, cursorFile, deltaFile] = process.argv.slice(2);
if (!logFile || !cursorFile || !deltaFile) {
  console.error('usage: node build-api-delta.mjs <log-file> <cursor-file> <out-file>');
  process.exit(1);
}

const data = JSON.parse(fs.readFileSync(logFile, 'utf8'));

let cursor = '';
try { cursor = fs.readFileSync(cursorFile, 'utf8').trim(); } catch (e) {}
const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString();
const cutoff = (!cursor || cursor < sevenDaysAgo) ? sevenDaysAgo : cursor;

const out = {};
for (const [id, sess] of Object.entries(data.sessions || {})) {
  if (!sess.last_activity_at || sess.last_activity_at >= cutoff) {
    const { transcript, ...rest } = sess; // travels on /api/transcript instead
    out[id] = rest;
  }
}

fs.writeFileSync(deltaFile, JSON.stringify({ sessions: out }));
