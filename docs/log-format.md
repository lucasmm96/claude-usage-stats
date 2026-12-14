# Log Format

The log is stored as `~/.claude/claude-usage-stats/sessions.json` (or inside your backup repo if configured).

## Top-level structure

```json
{
  "sessions": {
    "<session_id>": { ... }
  }
}
```

## Session object

```json
{
  "session_id": "a1b2c3d4-...",
  "session_name": "Feature implementation",
  "profile": "client-a",
  "model": "Nemotron 3.5 Lightning (Free)",
  "started_at": "2026-10-05T10:00:00.000Z",
  "last_activity_at": "2026-10-05T11:52:00.000Z",
  "_state": {
    "total_in": 151200,
    "total_out": 9100,
    "last_ctx": 41,
    "real_model": "nvidia/nemotron-3.5-lightning:free",
    "custom_title": "Feature implementation",
    "title_scan_offset": 2131364,
    "transcript_offset": 2131364,
    "transcript_block": 163,
    "transcript_checked": "2131364:1765480123456"
  },
  "log": [ ... ],
  "transcript": [
    { "at": "2026-10-05T10:00:00.000Z", "content": "### 1 · 10:00:00 · Humano\n\nImplement the export feature.\n" }
  ]
}
```

| Field | Description |
|---|---|
| `session_id` | UUID from Claude Code's hook payload; stable across `--resume` |
| `session_name` | User-provided session name, if any |
| `profile` | Value of `$CLAUDE_USAGE_PROFILE` at the time of the exchange; `null` if unset |
| `model` | Commercial display name of the model at last activity (e.g. `"Nemotron 3.5 Lightning (Free)"`) |
| `started_at` | ISO timestamp of the first recorded exchange |
| `last_activity_at` | ISO timestamp of the most recent exchange |
| `_state` | Internal tracking state (do not rely on these values) |
| `_state.total_in` | Last seen cumulative input token count (for compact detection) |
| `_state.total_out` | Last seen cumulative output token count (for compact detection) |
| `_state.last_ctx` | Last non-zero context percentage (used for stale display) |
| `_state.real_model` | Internal: last seen model slug from the transcript (e.g. `"nvidia/nemotron-3.5-lightning:free"`). Used by the script to resolve the commercial name on subsequent calls. Do not rely on this field. |
| `_state.custom_title` | Internal: last session title seen in the transcript. Do not rely on this field. |
| `_state.title_scan_offset` | Internal: **byte** offset of the incremental transcript scan. Do not rely on this field. |
| `_state.transcript_offset` | Internal: **byte** offset of the transcript file already turned into pieces. Do not rely on this field. |
| `_state.transcript_block` | Internal: block number the last piece reached, so numbering continues across pieces. Do not rely on this field. |
| `_state.transcript_checked` | Internal: `"<size>:<mtimeMs>"` of the transcript file at the last attempt, so an unchanged file is not re-read. Do not rely on this field. |
| `transcript` | The session's transcript, as an append-only array of pieces. See below. |

## Session transcript

`transcript` holds the session's conversation as an **append-only array of pieces**,
one per exchange, mirroring `log`. Each piece is `{ at, content }`, where `content`
is the blocks that exchange produced, rendered to Markdown by
`scripts/lib/export-transcript.mjs`. It is the context needed to resume a session
later, kept inside the session object so it travels with the log instead of
depending on Claude Code's own transcript files still being around.

The pieces are the same rows the database keeps in `transcript_pieces`, so
uploading is a copy — nothing is re-rendered for the API.

- **Appended, never rewritten.** An exchange costs the size of its new blocks, not
  the size of the conversation. `_state.transcript_offset` (a **byte** offset) and
  `_state.transcript_block` (the block number reached) are the cursor; the block
  numbering continues across pieces, so the pieces read as one document when
  joined with a newline.
- **A piece is only appended when it is complete.** The renderer holds back a
  trailing assistant block — a response still streaming would otherwise become one
  block now and a second one later. It is emitted once a later record closes it, or
  once the session has been quiet for five minutes.
- **No header, no census.** Those depend on every record and would change on each
  append, so they are not stored. The session object already carries the metadata
  (start, end, model, duration), and the renderer still produces the whole document
  — header and skipped-record census included — on demand for any transcript file.
- **No clipping.** Tool inputs and results are included in full.
- **Absent when unavailable.** A session whose hook payload carried no
  `transcript_path`, or whose transcript file no longer exists, has no `transcript`
  key at all. It is also absent above 64 MB of transcript, where rendering would
  stall the status line.
- **`/clear` does not reset it.** `/clear` neither creates a new session nor
  truncates the transcript file, so the pieces keep accumulating and the array
  holds the session's whole history. A `--resume` that lands in another project
  directory *does* hand the hook a different file; the byte offset then rewinds and
  the new file's blocks are appended, with the block numbering carrying on.
- **Subagents are not captured separately.** `subagents/agent-*.jsonl` files are
  not read; the sidechain records that live inside the main transcript are.
- **Sent to the API on its own endpoint.** The transcript never rides the session
  delta posted to `/api/ingest` (`scripts/lib/build-api-delta.mjs` strips it): a
  session runs to megabytes and the serverless request-body limit is 4.5 MB.
  Pieces go to `POST /api/transcript`, one batch per hook call, and are read back
  with `GET /api/transcript?session_id=…` — the assembled Markdown, or with
  `&include=pieces` the rows that make it up.
- **A session from before this field can be reconstructed.** Its raw JSONL is
  still under `~/.claude/projects/`, and `report/js/backfill-transcripts.mjs`
  renders those into pieces, uploads them and rebuilds the local log.
  `export-transcript.mjs --pieces --max-records N` splits one session into
  several pieces, cutting only at a `user` or `system` record — the records where
  the renderer flushes a pending assistant run — so the pieces still join back
  into exactly the body of the whole document. A piece's `at` is the timestamp of
  its first *dated* record (the records that open a file carry none), and it is
  clamped to rise with each piece: the database reassembles a transcript with
  `ORDER BY at`, so a piece dated before its predecessor would scramble it.

**Warning:** this field holds the conversation, not just counters. With no
clipping, whatever appeared in tool output — tokens, keys, file contents — is in
the log in the clear. The log is already private and is committed to your backup
repo if you configured one; treat it accordingly.

## Log entry: exchange

```json
{
  "at": "2026-10-05T10:18:00.000Z",
  "input_tokens": 1,
  "cache_read_tokens": 101200,
  "cache_write_tokens": 3100,
  "output_tokens": 1250,
  "context_pct": 53,
  "model": "Nemotron 3.5 Lightning (Free)"
}
```

| Field | Description |
|---|---|
| `at` | ISO timestamp |
| `input_tokens` | Raw (non-cached) input tokens for this exchange |
| `cache_read_tokens` | Tokens served from prompt cache (cheap) |
| `cache_write_tokens` | Tokens written to prompt cache (more expensive) |
| `output_tokens` | Output tokens generated |
| `context_pct` | Context window fill % at the time of this exchange |
| `model` | Commercial display name of the model that generated this response (the requested model, or the routed model when a freshly scanned router slug differs). Absent on old log entries and exchanges where `transcript_path` was not available. When absent, the report falls back to the session-level `model` field for pricing and display. |

**Note:** `cache_write_tokens` spikes after a cold start or `--resume` because the full prompt must be re-cached. Subsequent exchanges in the same session have high `cache_read_tokens` and low `cache_write_tokens`.

**Note on `model` accuracy:** entries carry the payload's `display_name` — the model Claude Code *requested*. When the freshly scanned transcript slug denotes a different model than requested (router aliases like `openrouter/free`/`openrouter/auto`, where OpenRouter routes each request to a real model), the **routed** model's resolved name is recorded instead, so per-entry attribution reflects what actually answered. The routed slug is read from the transcript incrementally per hook call; if two exchanges complete between hook calls (background agents, parallel streams), only the last assistant entry's slug is scanned — rare, and the entry then falls back to the requested name.

**Note on heuristic names:** when `models-cache.json` does not exist or does not contain an entry for the slug (e.g. on first install), the script generates a name heuristically by stripping the provider prefix and `:free`/`:beta`/`:nitro` suffixes and capitalizing words. Example: `anthropic/claude-sonnet-4-5` → `Claude Sonnet 4 5`. The cache (fetched automatically in background from `openrouter.ai/api/v1/models`, TTL 24h) corrects these names on subsequent calls.

## Log entry: compact event

```json
{
  "at": "2026-10-05T11:14:00.000Z",
  "event": "compact",
  "context_pct": 0
}
```

A compact event is recorded when the cumulative token totals decrease (indicating Claude Code condensed the context). `context_pct` is typically 0 at this moment.

## Cache hit rate

```
cache_hit_rate = cache_read_tokens / (input_tokens + cache_read_tokens + cache_write_tokens)
```

A high cache hit rate (>90%) means most input was served from cache, significantly reducing cost.
