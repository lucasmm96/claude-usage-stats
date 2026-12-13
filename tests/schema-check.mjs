#!/usr/bin/env node
// Checks that api/schema.sql applies the same statements as the initSchema in
// api/lib/db.js.
//
// The two exist for different reasons — db.js runs on every request so a fresh
// deployment needs no manual step, and schema.sql is the runnable form for
// applying changes by hand. If they drift, a database created one way and a
// database migrated the other end up different, and nothing else would notice.
//
// Usage: node tests/schema-check.mjs   (exit 1 on divergence)

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

// Line comments are stripped before splitting on ';' — a comment may contain one.
//
// Line endings are normalized first, and the comment pattern has no `$`. With
// CRLF the two would combine badly: `.` does not match \r, and in JavaScript `$`
// without the `m` flag matches only the very end of the input — so `/--.*$/`
// silently strips nothing, and the file would look like it had far more
// statements than it does. Git checks the file out as CRLF here (`.gitattributes`
// has `* text=auto`), so this is the normal case, not an edge case.
const stripComments = (s) => s
  .replace(/\r\n?/g, '\n')
  .split('\n').map((l) => l.replace(/--.*/, '')).join('\n');
const norm = (s) => s.replace(/\s+/g, ' ').replace(/;\s*$/, '').trim().toLowerCase();

const dbSource = fs.readFileSync(path.join(ROOT, 'api/lib/db.js'), 'utf8');
const fromDb = [...dbSource.matchAll(/await sql`([\s\S]*?)`/g)].map((m) => norm(m[1]));

const fromFile = stripComments(fs.readFileSync(path.join(ROOT, 'api/schema.sql'), 'utf8'))
  .split(';').map(norm).filter(Boolean);

const missing = fromDb.filter((s) => !fromFile.includes(s));
const extra = fromFile.filter((s) => !fromDb.includes(s));

if (missing.length || extra.length) {
  console.error(`schema divergence: db.js has ${fromDb.length}, schema.sql has ${fromFile.length}`);
  for (const s of missing) console.error('  missing from schema.sql: ' + s.slice(0, 110));
  for (const s of extra) console.error('  only in schema.sql: ' + s.slice(0, 110));
  process.exit(1);
}

console.log(`schema-check: ok (${fromDb.length} statements match)`);
