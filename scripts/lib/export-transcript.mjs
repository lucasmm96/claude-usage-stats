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

import fs from 'fs';

const [, , transcriptPath, ...rest] = process.argv;
if (!transcriptPath) {
  console.error('usage: node export-transcript.mjs <transcript.jsonl> [--out FILE] [--max-input N] [--max-result N] [--full]');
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

const raw = fs.readFileSync(transcriptPath, 'utf8');
const recs = raw.split('\n').filter(l => l.trim())
  .map(l => { try { return JSON.parse(l); } catch { return null; } })
  .filter(Boolean);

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
const lastOf = (fn) => {
  for (let i = recs.length - 1; i >= 0; i--) { const v = fn(recs[i]); if (v) return v; }
  return null;
};

// ---------------------------------------------------------------------------
// header
// ---------------------------------------------------------------------------
const sessionId = lastOf(e => e.sessionId) ?? '(unknown)';
const cwd       = lastOf(e => e.cwd) ?? '(unknown)';
const branch    = lastOf(e => e.gitBranch) ?? '(unknown)';
const title     = lastOf(e => e.type === 'custom-title' && e.customTitle)
               || lastOf(e => e.type === 'ai-title' && e.aiTitle)
               || '(sem título)';
const models = [...new Set(recs.filter(e => e.type === 'assistant' && e.message?.model).map(e => e.message.model))];
const ts = recs.map(e => e.timestamp).filter(Boolean).sort();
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

// ---------------------------------------------------------------------------
// body
// ---------------------------------------------------------------------------
const SKIP = new Set([
  'mode', 'permission-mode', 'atis-latch', 'last-prompt', 'custom-title',
  'agent-name', 'ai-title', 'file-history-snapshot', 'file-history-delta',
  'queue-operation', 'tools-used', 'cost-state', 'attachment',
  'api-request', 'api-request-blob', 'api-request-shape',
]);
const skipped = {};
let n = 0;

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

// pending assistant block, flushed when a non-assistant record appears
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

for (const e of recs) {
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

// ---------------------------------------------------------------------------
// skipped-record census (so "complete" is auditable)
// ---------------------------------------------------------------------------
const skippedRows = Object.entries(skipped).sort((a, b) => b[1] - a[1]);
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
