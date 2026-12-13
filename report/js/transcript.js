// ---- Session transcript viewer ----
//
// A modal that shows what a session actually said: the raw Markdown (highlighted)
// and the rendered document, with a copy button.
//
// Where the text comes from depends on how the report was loaded. A local file, a
// URL or a GitHub repo carries `session.transcript` — an append-only array of
// pieces, one per exchange. The Database source carries only `has_transcript`, so
// the text is fetched from GET /api/transcript when the modal opens.

const TRANSCRIPT_TABS = ['raw', 'rendered'];

let _transcriptTrigger   = null;  // element to hand focus back to on close
let _transcriptSessionId = null;  // the session the open modal belongs to
let _transcriptText      = null;  // the Markdown, once resolved
let _transcriptDrawn     = false; // the rendered tab is built on first view

// Escapes text for interpolation into HTML. A transcript is arbitrary tool output
// and model prose, so this is the only thing standing between it and the DOM —
// nothing below may interpolate an unescaped value.
function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

// Inline spans, applied to text that has already been escaped. The replacements
// only insert tags we wrote, and none of them can be forged from the source.
function mdInline(escaped) {
  return escaped
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[\s(])_([^_]+)_(?=[\s.,;:)]|$)/g, '$1<em>$2</em>');
}

const MD_FENCE    = /^\s*```(\w*)\s*$/;
const MD_CLOSE    = /^\s*```\s*$/;
const MD_HEADING  = /^(#{1,6})\s+(.*)$/;
const MD_RULE     = /^\s*(-{3,}|\*{3,})\s*$/;
const MD_ITEM     = /^\s*-\s+/;
const MD_SEPARATOR = /^\s*\|?[\s:|-]+\|[\s:|-]*$/;

function mdIsBlockStart(line) {
  return !line.trim() || MD_FENCE.test(line) || MD_HEADING.test(line)
      || MD_RULE.test(line) || MD_ITEM.test(line);
}

// Renders the transcript's Markdown to HTML.
//
// The dialect is closed — it is produced by scripts/lib/export-transcript.mjs:
// headings (#/##/###), pipe tables, fenced code (with and without a language),
// inline code, **bold**, _italic_, `-` lists nested with two spaces, and `---`.
// Assistant and user text is emitted verbatim, so anything outside that subset
// has to survive as escaped text rather than being interpreted.
function renderMarkdown(md) {
  const lines = String(md ?? '').split('\n');
  const html = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Fenced code comes first: its content must never be parsed as Markdown.
    const fence = line.match(MD_FENCE);
    if (fence) {
      const lang = fence[1];
      const body = [];
      i++;
      while (i < lines.length && !MD_CLOSE.test(lines[i])) { body.push(lines[i]); i++; }
      i++; // the closing fence, or the end of the text
      html.push(
        '<pre class="tx-code"' + (lang ? ' data-lang="' + escapeHtml(lang) + '"' : '') +
        '><code>' + escapeHtml(body.join('\n')) + '</code></pre>'
      );
      continue;
    }

    if (!line.trim()) { i++; continue; }

    const heading = line.match(MD_HEADING);
    if (heading) {
      // Shifted so the modal's own title stays the top of the outline.
      const level = Math.min(heading[1].length + 2, 6);
      html.push('<h' + level + '>' + mdInline(escapeHtml(heading[2])) + '</h' + level + '>');
      i++;
      continue;
    }

    if (MD_RULE.test(line)) { html.push('<hr>'); i++; continue; }

    // Pipe table: a header row followed by a separator row.
    if (line.includes('|') && i + 1 < lines.length && MD_SEPARATOR.test(lines[i + 1])) {
      const cells = (l) => l.replace(/^\s*\|/, '').replace(/\|\s*$/, '').split('|').map((c) => c.trim());
      const head = cells(line);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) { rows.push(cells(lines[i])); i++; }
      html.push(
        '<table class="tx-table"><thead><tr>' + head.map((c) => '<th>' + mdInline(escapeHtml(c)) + '</th>').join('') +
        '</tr></thead><tbody>' +
        rows.map((r) => '<tr>' + r.map((c) => '<td>' + mdInline(escapeHtml(c)) + '</td>').join('') + '</tr>').join('') +
        '</tbody></table>'
      );
      continue;
    }

    // List. A tool item is a bullet whose fenced input is indented under it.
    if (MD_ITEM.test(line)) {
      const items = [];
      while (i < lines.length && MD_ITEM.test(lines[i])) {
        const parts = [mdInline(escapeHtml(lines[i].replace(MD_ITEM, '')))];
        i++;
        if (i < lines.length && /^\s{2,}```/.test(lines[i])) {
          const body = [];
          i++;
          while (i < lines.length && !MD_CLOSE.test(lines[i])) { body.push(lines[i].replace(/^\s{2}/, '')); i++; }
          i++;
          parts.push('<pre class="tx-code"><code>' + escapeHtml(body.join('\n')) + '</code></pre>');
        }
        items.push('<li>' + parts.join('') + '</li>');
      }
      html.push('<ul class="tx-list">' + items.join('') + '</ul>');
      continue;
    }

    // Paragraph: consecutive lines until a blank one or the next block.
    const para = [line];
    i++;
    while (i < lines.length && !mdIsBlockStart(lines[i])) { para.push(lines[i]); i++; }
    html.push('<p>' + mdInline(escapeHtml(para.join('\n'))) + '</p>');
  }

  return html.join('\n');
}

// Highlights the raw Markdown, so the source tab reads like a code editor rather
// than a wall of monospace. Every fragment is escaped before any span is added.
function highlightMarkdown(md) {
  return String(md ?? '').split('\n').map((line) => {
    if (MD_FENCE.test(line) || MD_RULE.test(line)) {
      return '<span class="syn-fence">' + escapeHtml(line) + '</span>';
    }
    const heading = line.match(MD_HEADING);
    if (heading) {
      return '<span class="syn-heading">' + escapeHtml(line) + '</span>';
    }
    return escapeHtml(line)
      .replace(/`([^`]+)`/g, '<span class="syn-code">`$1`</span>')
      .replace(/\*\*([^*]+)\*\*/g, '<span class="syn-strong">**$1**</span>');
  }).join('\n');
}

// ---- modal ----
function setTranscriptStatus(message) {
  const el = document.getElementById('tx-status');
  if (el) el.textContent = message || '';
}

function setTranscriptPanel(id, html) {
  const el = document.getElementById(id);
  if (el) el.innerHTML = html;
}

function switchTranscriptTab(name) {
  for (const tab of TRANSCRIPT_TABS) {
    const active = tab === name;
    const panel = document.getElementById('tx-panel-' + tab);
    const btn = document.getElementById('tx-tab-btn-' + tab);
    if (panel) panel.classList.toggle('active', active);
    if (btn) {
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    }
  }
  // The rendered tab is the expensive one — build it the first time it is shown,
  // not when the modal opens. A long session is a couple of megabytes.
  if (name === 'rendered' && !_transcriptDrawn && _transcriptText) {
    _transcriptDrawn = true;
    setTranscriptPanel('tx-panel-rendered', '<div class="tx-body">' + renderMarkdown(_transcriptText) + '</div>');
  }
}

// Resolves the session's transcript to a single Markdown string, whichever
// source the report was loaded from.
async function resolveTranscript(sess) {
  if (Array.isArray(sess.transcript)) {
    return sess.transcript.map((p) => (p && typeof p.content === 'string' ? p.content : '')).join('\n');
  }
  if (sess.has_transcript && typeof fetchTranscript === 'function') {
    return await fetchTranscript(sess.session_id);
  }
  return null;
}

function openTranscriptModal() {
  const sess = (typeof globalData !== 'undefined' && globalData && activeSessId)
    ? globalData.sessions[activeSessId] : null;
  if (!sess) return;

  _transcriptTrigger   = document.activeElement;
  _transcriptSessionId = sess.session_id;
  _transcriptText      = null;
  _transcriptDrawn     = false;

  const overlay = document.getElementById('transcript-modal-overlay');
  const title = document.getElementById('transcript-title');
  if (title) title.textContent = sess.session_name || sess.session_id;
  setTranscriptStatus('');
  setTranscriptPanel('tx-panel-raw', '<div class="tx-note">Loading…</div>');
  setTranscriptPanel('tx-panel-rendered', '');
  switchTranscriptTab('raw');
  overlay.classList.add('open');
  // Move focus into the dialog, like the other modals do.
  const firstTab = document.getElementById('tx-tab-btn-raw');
  if (firstTab) firstTab.focus();

  resolveTranscript(sess).then((text) => {
    if (_transcriptSessionId !== sess.session_id) return; // closed, or reopened elsewhere
    _transcriptText = text || '';
    if (!_transcriptText) {
      setTranscriptPanel('tx-panel-raw', '<div class="tx-note">This session has no stored transcript.</div>');
      return;
    }
    setTranscriptPanel('tx-panel-raw', '<pre class="tx-source">' + highlightMarkdown(_transcriptText) + '</pre>');
  }).catch((err) => {
    if (_transcriptSessionId !== sess.session_id) return;
    setTranscriptPanel('tx-panel-raw',
      '<div class="tx-note">Could not load the transcript: ' + escapeHtml(err && err.message ? err.message : err) + '</div>');
  });
}

function closeTranscriptModal() {
  const overlay = document.getElementById('transcript-modal-overlay');
  if (!overlay || !overlay.classList.contains('open')) return;
  overlay.classList.remove('open');
  _transcriptSessionId = null;
  if (_transcriptTrigger && document.contains(_transcriptTrigger)) _transcriptTrigger.focus();
  _transcriptTrigger = null;
}

// The modal holds a snapshot of one session. When the detail panel moves to a
// different one, that snapshot is no longer what the panel is about.
function closeTranscriptForSession(sessionId) {
  if (_transcriptSessionId && _transcriptSessionId !== sessionId) closeTranscriptModal();
}

async function copyTranscript() {
  const text = _transcriptText || '';
  if (!text) return;

  let ok = false;
  if (navigator.clipboard && window.isSecureContext) {
    try { await navigator.clipboard.writeText(text); ok = true; } catch (e) { ok = false; }
  }
  if (!ok) {
    // The clipboard API needs a secure context, and the README points people at
    // file:// — so keep a selection-based fallback.
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.className = 'tx-clip';
    document.body.appendChild(ta);
    ta.select();
    try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    document.body.removeChild(ta);
  }
  setTranscriptStatus(ok ? 'Copied to the clipboard.' : 'Could not copy — select the text and copy it manually.');
}
