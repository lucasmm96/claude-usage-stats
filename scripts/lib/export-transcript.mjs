#!/usr/bin/env node
// Exports a Claude Code transcript (JSONL) to a readable Markdown transcript.
//
// Deterministic: no LLM, no network, no dependencies. Every line is either read
// from the transcript or formatted by code below.
//
// What is included: user prompts, assistant text, tool calls (name + input),
// tool results, harness/system messages, and notable system records.
// What is skipped: internal plumbing (api-request*, mode, permission-mode,
// atis-latch, queue-operation, attachments, file-history snapshots, cost-state).
// A per-type count of everything skipped is printed at the end of the file.
//
// Usage:
//   node export-transcript.mjs <transcript.jsonl> [--out FILE]
//                              [--max-input N] [--max-result N] [--full]
//
//   --full   do not clip tool inputs or results (file can get very large)
//
// Pieces mode — emits only the blocks after a byte offset, with no header and no
// skipped-record census, so a caller can store the transcript incrementally (one
// row per exchange) instead of re-sending the whole document:
//
//   node export-transcript.mjs <transcript.jsonl> --pieces --from N --block M
//                              [--flush-tail] [--full] [--max-records N] [--all-pieces]
//
//   --from N        byte offset to resume from (from a previous run's report)
//   --block M       block number the previous run stopped at, so numbering continues
//   --flush-tail    also emit a trailing assistant run. Without it the run is held
//                   back: a response still streaming would otherwise be emitted as
//                   one block and then continue as a second one.
//   --max-records N cap the piece at N records, so a caller rendering a whole
//                   session can split it into several pieces instead of one
//                   document-sized piece. The cut is moved forward to the next
//                   `user` or `system` record, where the renderer would flush a
//                   pending assistant run anyway — so the pieces still join back
//                   into exactly the body of the whole document. A piece whose
//                   records render no block comes back empty, and a caller that
//                   stores pieces should drop it rather than store a blank one.
//   --all-pieces    render the whole file in one run and print every piece as a
//                   JSON array of {at, content}. Without it a caller rendering a
//                   long session must spawn once per piece, and each spawn
//                   re-reads and re-parses the whole transcript.
//
// Pieces mode writes the piece to stdout and reports where it stopped on stderr,
// along with the timestamp of its first dated record (for a caller dating the
// piece) — `-` when it covers no record that has one.

import fs from 'fs';

const [, , transcriptPath, ...rest] = process.argv;
if (!transcriptPath) {
  console.error('usage: node export-transcript.mjs <transcript.jsonl> [--out FILE] [--max-input N] [--max-result N] [--full] [--pieces --from N --block M [--flush-tail] [--max-records N] [--all-pieces]]');
  process.exit(1);
}
const arg = (name, dflt) => {
  const i = rest.indexOf(name);
  return i !== -1 ? rest[i + 1] : dflt;
};
const FULL = rest.includes('--full');
const MAX_INPUT  = FULL ? Infinity : Number(arg('--max-input', 800));
const MAX_RESULT = FULL ? Infinity : Number(arg('--max-result', 1500));
const OUT = arg('--out', null);
const PIECES = rest.includes('--pieces');
const FROM = Number(arg('--from', 0)) || 0;
const START_BLOCK = Number(arg('--block', 0)) || 0;
const FLUSH_TAIL = rest.includes('--flush-tail');
// Upper bound on the records one piece covers, 0 meaning no bound. A caller
// storing a whole session as pieces uses it to keep each piece small; the cut is
// moved forward to a run boundary in renderBlocks, so the pieces still
// concatenate back into the document body exactly.
const MAX_RECORDS = Number(arg('--max-records', 0)) || 0;
// Emit every piece of the file in one run, as a JSON array, instead of the one
// window this mode otherwise prints. One process for a whole session.
const ALL_PIECES = rest.includes('--all-pieces');

const raw = fs.readFileSync(transcriptPath, 'utf8');

// Records carry the byte offset where their line starts: pieces mode resumes by
// offset, and a byte offset is what survives across runs (a record index would
// shift if the file were rewritten).
const recs = [];
{
  let off = 0;
  for (const line of raw.split('\n')) {
    const start = off;
    off += Buffer.byteLength(line, 'utf8') + 1;
    if (!line.trim()) continue;
    let parsed = null;
    try { parsed = JSON.parse(line); } catch { /* incomplete or invalid line */ }
    if (parsed) recs.push({ rec: parsed, start });
  }
}

const clip = (s, n) => {
  s = String(s ?? '');
  if (!Number.isFinite(n) || s.length <= n) return s;
  return s.slice(0, n).trimEnd() + `\n… [+${s.length - n} caracteres]`;
};
const fence = (s, lang = '') => '```' + lang + '\n' + s + '\n```';

// Terminal escape sequences and control characters arrive through tool output
// (colored command output, progress bars, the status line). They are invisible
// in a terminal but render as garbage in a Markdown file — strip them at render
// time. The source JSONL is left untouched.
const ANSI = /\x1B(?:\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/g;
const cleanOutput = (s) => s
  .replace(ANSI, '')
  .replace(/\r\n?/g, '\n')
  .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '');
const hhmm = (t) => t ? t.slice(11, 19) : '--:--:--';

const SKIP = new Set([
  'mode', 'permission-mode', 'atis-latch', 'last-prompt', 'custom-title',
  'agent-name', 'ai-title', 'file-history-snapshot', 'file-history-delta',
  'queue-operation', 'tools-used', 'cost-state', 'attachment',
  'api-request', 'api-request-blob', 'api-request-shape',
]);

const textOf = (c) => {
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.filter(b => b?.type === 'text').map(b => b.text).join('');
  return '';
};
const resultTextOf = (c) => {
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) {
    return c.map(b => {
      if (typeof b === 'string') return b;
      if (b?.type === 'text') return b.text;
      if (b?.content != null) return typeof b.content === 'string' ? b.content : JSON.stringify(b.content);
      return '';
    }).filter(Boolean).join('\n');
  }
  return JSON.stringify(c);
};

// ---------------------------------------------------------------------------
// block rendering — shared by both modes
// ---------------------------------------------------------------------------
// `entries` are {rec, start} in file order. `firstIndex` skips records already
// covered by an earlier piece; `startBlock` continues the block numbering so the
// reassembled pieces read as one document.
//
// Returns the lines, the block number reached, the skipped census, and the index
// the next run should resume from.
function renderBlocks(entries, { firstIndex = 0, startBlock = 0, flushTail = true, maxRecords = 0 } = {}) {
  const L = [];
  const skipped = {};
  let n = startBlock;

  // A trailing assistant run is held back unless flushTail: while a response is
  // still streaming, emitting it now would produce one block, and the rest of the
  // same response a second one.
  let lastNonAssistant = -1;
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i].rec.type !== 'assistant') { lastNonAssistant = i; break; }
  }
  // lastNonAssistant is -1 when the slice is one whole assistant run: the tail
  // then starts at 0, and the run is held back like any other.
  const tailStart = lastNonAssistant + 1;
  const holdBack = !flushTail && tailStart < entries.length;
  let end = holdBack ? tailStart : entries.length;

  // Bound one piece to maxRecords (a caller storing a whole session as pieces
  // uses it to keep each piece small). The cut has to land where this loop would
  // itself flush a pending assistant run — that is, on a `user` or `system`
  // record, since every other type falls through to the skip census without
  // flushing. Cutting anywhere else emits a run here and again in the next
  // piece: two blocks where the whole document has one, and a concatenation of
  // the pieces that no longer reproduces the document. So skipped records are
  // walked over, not stopped at. Bounded by `end`, or a slice that is one long
  // trailing assistant run walks off the array.
  if (maxRecords > 0 && firstIndex + maxRecords < end) {
    let cut = firstIndex + maxRecords;
    while (cut < end && entries[cut].rec.type !== 'user' && entries[cut].rec.type !== 'system') cut++;
    end = cut;
  }

  let pending = null;
  const flush = () => {
    if (!pending) return;
    const { at, texts, tools } = pending;
    if (!texts.length && !tools.length) { pending = null; return; }
    n++;
    L.push(`### ${n} · ${hhmm(at)} · Assistente${pending.side ? ' _(subagente)_' : ''}`);
    L.push('');
    for (const t of texts) { L.push(t); L.push(''); }
    if (tools.length) {
      L.push('**Ferramentas**');
      L.push('');
      for (const t of tools) {
        L.push(`- \`${t.name}\``);
        if (t.input) L.push('  ' + fence(clip(t.input, MAX_INPUT), 'json').replace(/\n/g, '\n  '));
      }
      L.push('');
    }
    pending = null;
  };

  for (let i = firstIndex; i < end; i++) {
    const e = entries[i].rec;

    if (e.type === 'assistant' && Array.isArray(e.message?.content)) {
      if (!pending) pending = { at: e.timestamp, texts: [], tools: [], side: e.isSidechain === true };
      for (const b of e.message.content) {
        if (b?.type === 'text' && b.text?.trim()) pending.texts.push(b.text.trim());
        if (b?.type === 'tool_use' && b.name) {
          pending.tools.push({ name: b.name, input: b.input && Object.keys(b.input).length ? JSON.stringify(b.input, null, 2) : '' });
        }
      }
      continue;
    }

    if (e.type === 'user') {
      const c = e.message?.content;
      flush();
      const isToolResult = Array.isArray(c) && c.some(b => b?.type === 'tool_result');
      if (isToolResult) {
        n++;
        L.push(`### ${n} · ${hhmm(e.timestamp)} · Resultado`);
        L.push('');
        for (const b of c.filter(b => b?.type === 'tool_result')) {
          if (b.is_error) L.push('_(erro)_');
          L.push(fence(clip(resultTextOf(b.content), MAX_RESULT)));
          L.push('');
        }
        continue;
      }
      const txt = textOf(c).trim();
      if (!txt) continue;
      // promptSource decides the label. An ABSENT promptSource on a text record
      // means the harness wrote it (command output, reminders) — not the user.
      const src = e.promptSource === 'typed' || e.promptSource === 'queued' ? 'Humano' : 'Sistema';
      n++;
      L.push(`### ${n} · ${hhmm(e.timestamp)} · ${src}${e.isSidechain ? ' _(subagente)_' : ''}${e.promptSource === 'queued' ? ' _(enfileirado)_' : ''}`);
      L.push('');
      L.push(txt);
      L.push('');
      continue;
    }

    if (e.type === 'system') {
      flush();
      if (!e.subtype || e.subtype === 'turn_duration') { skipped['system/' + (e.subtype || '?')] = (skipped['system/' + (e.subtype || '?')] || 0) + 1; continue; }
      n++;
      L.push(`### ${n} · ${hhmm(e.timestamp)} · Sistema _(${e.subtype})_`);
      L.push('');
      if (e.content) { L.push(clip(String(e.content), MAX_RESULT)); L.push(''); }
      continue;
    }

    skipped[e.type] = (skipped[e.type] || 0) + 1;
  }
  flush();

  return { lines: L, blocks: n, skipped, nextIndex: end, holdBack };
}

// ---------------------------------------------------------------------------
// pieces mode
// ---------------------------------------------------------------------------
const RAW_BYTES = Buffer.byteLength(raw, 'utf8');

// Renders one window: the records at or after `from`, capped at maxRecords and
// stopped where the renderer would itself flush a pending assistant run.
function renderWindow(from, startBlock, flushTail) {
  const found = recs.findIndex(r => r.start >= from);
  const firstIndex = found === -1 ? recs.length : found;
  const { lines, blocks, nextIndex, holdBack } = renderBlocks(recs, {
    firstIndex, startBlock, flushTail, maxRecords: MAX_RECORDS,
  });

  // The piece's own first timestamp, for a caller that stores pieces and has to
  // date them. Deliberately not just the first record's: the records that open a
  // session — mode, custom-title, last-prompt, attachment, file-history-snapshot
  // — carry no timestamp at all, so the first record that has one is reported.
  // Empty when the window covers no record that has one.
  let firstTs = '';
  for (let i = firstIndex; i < nextIndex; i++) {
    const t = recs[i].rec.timestamp;
    if (typeof t === 'string' && t) { firstTs = t; break; }
  }

  return {
    body: cleanOutput(lines.join('\n')),
    blocks,
    nextIndex,
    // Where the next window resumes. When the tail was held back this is the
    // offset of the run's first record, so nothing is skipped and nothing is
    // emitted twice.
    nextStart: nextIndex < recs.length ? recs[nextIndex].start : RAW_BYTES,
    holdBack,
    firstTs,
  };
}

// --all-pieces: the whole file in one process, as a JSON array. A caller
// rendering a long session into pieces otherwise has to spawn once per piece,
// and every spawn re-reads and re-parses the entire transcript — minutes of work
// where one pass does it in milliseconds.
if (PIECES && ALL_PIECES) {
  const out = [];
  let from = FROM;
  let block = START_BLOCK;
  while (from < RAW_BYTES) {
    const w = renderWindow(from, block, true);
    if (!Number.isFinite(w.nextStart) || w.nextStart <= from) break;
    if (w.body) out.push({ at: w.firstTs, content: w.body });
    block = w.blocks;
    from = w.nextStart;
  }
  process.stdout.write(JSON.stringify(out));
  process.stderr.write(`[pieces | count: ${out.length} | blocks: ${START_BLOCK} -> ${block}]\n`);
  process.exit(0);
}

if (PIECES) {
  const w = renderWindow(FROM, START_BLOCK, FLUSH_TAIL);
  process.stdout.write(w.body);
  process.stderr.write(
    `[piece | from: ${FROM} | to: ${w.nextStart} | blocks: ${START_BLOCK} -> ${w.blocks}` +
    ` | bytes: ${Buffer.byteLength(w.body)} | at: ${w.firstTs || '-'}` +
    `${w.holdBack ? ' | tail held back' : ''}]\n`
  );
  process.exit(0);
}

// ---------------------------------------------------------------------------
// whole-document mode
// ---------------------------------------------------------------------------
const allRecs = recs.map(r => r.rec);
const lastOf = (fn) => {
  for (let i = allRecs.length - 1; i >= 0; i--) { const v = fn(allRecs[i]); if (v) return v; }
  return null;
};

const sessionId = lastOf(e => e.sessionId) ?? '(unknown)';
const cwd       = lastOf(e => e.cwd) ?? '(unknown)';
const branch    = lastOf(e => e.gitBranch) ?? '(unknown)';
const title     = lastOf(e => e.type === 'custom-title' && e.customTitle)
               || lastOf(e => e.type === 'ai-title' && e.aiTitle)
               || '(sem título)';
const models = [...new Set(allRecs.filter(e => e.type === 'assistant' && e.message?.model).map(e => e.message.model))];
const ts = allRecs.map(e => e.timestamp).filter(Boolean).sort();
const mins = ts.length ? Math.round((Date.parse(ts[ts.length - 1]) - Date.parse(ts[0])) / 60000) : 0;

const L = [];
L.push(`# Transcrição — ${title}`);
L.push('');
L.push('| | |');
L.push('|---|---|');
L.push(`| Sessão | \`${sessionId}\` |`);
L.push(`| Projeto | \`${cwd}\` |`);
L.push(`| Branch | \`${branch}\` |`);
L.push(`| Modelo(s) | ${models.join(', ') || '(desconhecido)'} |`);
L.push(`| Início | ${ts[0] ?? '?'} |`);
L.push(`| Fim | ${ts[ts.length - 1] ?? '?'} |`);
L.push(`| Duração | ${mins} min |`);
L.push(`| Registros no JSONL | ${recs.length} |`);
L.push('');
L.push('---');
L.push('');

const rendered = renderBlocks(recs, { flushTail: true });
L.push(...rendered.lines);
const n = rendered.blocks;

// ---------------------------------------------------------------------------
// skipped-record census (so "complete" is auditable)
// ---------------------------------------------------------------------------
const skippedRows = Object.entries(rendered.skipped).sort((a, b) => b[1] - a[1]);
if (skippedRows.length) {
  L.push('---');
  L.push('');
  L.push('## Registros omitidos');
  L.push('');
  L.push('Registros internos do Claude Code, sem conteúdo conversacional:');
  L.push('');
  L.push('| tipo | quantidade |');
  L.push('|---|---|');
  for (const [t, c] of skippedRows) L.push(`| \`${t}\` | ${c} |`);
  L.push('');
}

const out = cleanOutput(L.join('\n'));
if (OUT) fs.writeFileSync(OUT, out, 'utf8');
else process.stdout.write(out);

process.stderr.write(
  `[bytes: ${Buffer.byteLength(out)} | blocos: ${n}` +
  ` | omitidos: ${skippedRows.reduce((s, r) => s + r[1], 0)}` +
  ` | raw jsonl: ${(raw.length / 1024).toFixed(0)}KB${OUT ? ' | wrote ' + OUT : ''}]\n`
);
