# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project overview

A Claude Code status line hook that persists token usage and context window data across sessions. Users install `scripts/claude-usage-stats.sh` plus its `scripts/lib/` modules into `~/.claude/claude-usage-stats/` and register the hook in `~/.claude/settings.json`. The report is a zero-dependency SPA that renders the log with cost estimates. There is no build step. `tests/run.sh` covers the hook, API, and report helpers; design checks live in `tests/design-check.mjs`. The optional `api/` directory holds Vercel serverless functions (not required for local use).

## Files

- **`scripts/claude-usage-stats.sh`** — the status line hook. A bash script with an embedded `node -` one-liner (no npm deps). Claude Code calls it after every response, piping a JSON payload to stdin.
- **`scripts/lib/export-transcript.mjs`** — renders a session's JSONL transcript to Markdown (`--full` means no clipping). The hook calls it in `--pieces` mode to fill each piece of `session.transcript`; standalone, it renders the whole document with header and census. No dependency beyond `fs`.
- **`scripts/lib/build-api-delta.mjs`** — builds the 7-day session delta the hook POSTs to `/api/ingest`, stripping the local-only `transcript`.
- **`scripts/lib/build-transcript-upload.mjs`** — picks the transcript pieces the database has not seen and writes the `POST /api/transcript` payload.
- **`report/index.html`** — the SPA entry; loads `report/js/*` in order (see script tags — order matters).
- **`report/js/config.js`** — localStorage keys and globals (`globalData`, `activeModels`, …).
- **`report/js/pricing.js`** — pricing storage (schema v2), modal logic, cost calculation, source icons.
- **`report/js/portkey.js`** — Portkey price auto-population engine (fetch, resolution, sync timer).
- **`report/js/utils.js`** — shared helpers, `findPrice`/`entryModelPrice` (retro pricing via history), session filtering.
- **`report/js/render.js`**, **`log-table.js`**, **`daily-chart.js`**, **`charts.js`** — rendering + cost aggregations.
- **`report/js/transcript.js`** — the session transcript viewer: the modal, its two tabs, the Markdown renderer and highlighter, and the copy button. Reads `session.transcript` (file/URL/GitHub) or fetches `GET /api/transcript` (Database).
- **`report/js/loaders.js`**, **`github.js`**, **`api.js`**, **`auto-refresh.js`** — data loading paths and polling.
- **`report/css/`** — per-component stylesheets (`base`, `layout`, `modal`, `detail`, `log-table`, `transcript`, `tokens`, `motion`).
- **`api/`** — optional Vercel serverless deployment (auth, ingest, sessions) with its own `package.json`.
- **`examples/sessions.example.json`** — anonymized sample data. Update this when the log schema changes.
- **`docs/`** — user-facing documentation. `log-format.md` is the authoritative log schema; `pricing.md` documents the report pricing system; `design.md` is the report design contract.
- **`tests/run.sh`** — fixture tests for the hook, API, and report helpers.
- **`tests/design-check.mjs`** — zero-dependency static checks for the report design system.
- **`tests/visual.mjs`** — Chrome/CDP visual checks and screenshots (advisory).
- **`.claude/settings.json`** and **`.claude/hooks/`** — project-local SessionStart/PreToolUse design hooks.

## Architecture

### Hook pipeline (`claude-usage-stats.sh`)

1. Bash reads the full stdin payload into `$input`
2. Passes it to an inline `node -` script via heredoc (`JSEOF`)
3. Node.js parses the JSON, reads `~/.claude/claude-usage-stats/sessions.json`, finds/creates the session by `session_id`, then:
   - Detects compact events: `(total_in + total_out)` decreasing vs previous
   - Deduplicates streaming artifacts: identical token values on consecutive calls
   - Prefers the live `session_name` from the payload; falls back to scanning new bytes of the JSONL transcript (from `title_scan_offset`) for `custom-title` events
   - Resolves the model slug (`_state.real_model`) to a commercial display name via `models-cache.json` or `heuristicName`
   - Appends the exchange's new blocks to `session.transcript` as one piece, advancing the `_state.transcript_offset` / `transcript_block` cursor. A trailing assistant block is held back until a later record closes it, or until the session has been idle for five minutes
   - Serializes concurrent hook runs with an `mkdir` lock (stale after 10s), writes via temp file + atomic rename, and skips the write when nothing changed
   - Outputs a tab-separated string: `model\tctx_int\tctx_color\tctx_suffix\ttok_k`
4. Bash reads those five fields and formats the final colored status line string
5. If `BACKUP_REPO` is configured, a background subshell runs `git add/commit/push`

### Session state (`_state` object)

`_state` is the script's internal memory across calls. Key fields:
- `total_in` / `total_out` — last cumulative totals, used for compact detection
- `last_ctx` — last non-zero context %, shown with `~` suffix when current reading is 0
- `real_model` — last seen model slug (e.g. `"nvidia/nemotron-3.5-lightning:free"`); the report uses it to resolve Portkey prices
- `custom_title` / `title_scan_offset` — incremental JSONL scan position for session renames (`title_scan_offset` is a **byte** offset)
- `transcript_offset` / `transcript_block` / `transcript_checked` — the transcript-piece cursor: byte offset consumed, block number reached, and the `size:mtimeMs` last examined (so an unchanged file is not re-read)

`session.transcript` (session level, not `_state`) is the append-only array of pieces. It must be listed in the session-object rebuild literal, or it is dropped on the next call.

### Pricing pipeline (report)

- **Storage**: localStorage key `claude_usage_stats_pricing`, schema **version 2**. Each price entry: `{ input, cacheRead, cacheWrite, output }` (USD per million tokens) plus `source` (`manual|portkey|legacy`), `syncAt`, `lastAttemptAt`, `autoFailed`, `history[]` (past values with timestamps). The blob also carries `autoSyncTried` — one timestamp per model that has had its single automatic resync attempt. See `docs/pricing.md`.
- **Auto-population** (`portkey.js`): after every data load and every ~6h (jittered), collects every model in the log and fetches bulk pricing JSONs from `configs.portkey.ai/pricing/{provider}.json` (24h localStorage cache). Resolution order per model: `_state.real_model` slug → provider-name hint on the commercial name → `openrouter` aggregate JSON. Matching is fuzzy (normalized exact, then substring/token containment). `manual` entries are never overwritten; models absent from the API are flagged `autoFailed` (shown as `⚠`). A model seen with no price entry for the first time also fires the sync automatically — once per model, on data loads and auto-refresh polls alike (`autoSyncTried` records it before the sync runs, so a failed attempt never loops).
- **Costs**: `findPrice(key, pricing, timestamp?)` resolves a price, falling back to normalized/containment matches, then `pricing._default`. With a timestamp, it returns the price in effect at that date from `history` (retroactive). Manual prices have no history, so they apply to all dates.
- **UI**: the pricing modal (`#pricing-modal-overlay`) has Prices and Configured tabs; a resync button re-runs the Portkey sync; Configured shows inline source icons (`✓` Portkey, `✎` manual/legacy, `⚠` auto-fail) with sync dates; the modal is 800px wide, opens without a preloaded model.

### Report page (`report/index.html`)

Four data-loading paths, all converge to `loadJson()` → `renderAll()`:
- **Local file**: FileReader API
- **Public URL**: `fetch()` with CORS
- **Private GitHub repo**: `fetch()` to `api.github.com` with `Authorization: token <PAT>`, credentials stored in `localStorage`
- **Database API**: `fetch()` to the Vercel deployment with a bearer key

`loadJson` also kicks off the Portkey price sync. `auto-refresh.js` polls URL/GitHub/API sources with ETag, backoff and pause-on-hidden-tab.

## Testing changes

### Script (hook)

```bash
echo '{"session_id":"test-123","model":{"display_name":"Sonnet 4.6"},"context_window":{"used_percentage":42,"total_input_tokens":100000,"total_output_tokens":5000,"current_usage":{"input_tokens":10,"cache_read_input_tokens":80000,"cache_creation_input_tokens":1000,"output_tokens":500}}}' | bash scripts/claude-usage-stats.sh
```

To test with an empty/malformed payload (should degrade gracefully):

```bash
echo '{}' | bash scripts/claude-usage-stats.sh
```

The Node.js portion can be extracted and run with `node -e` for isolated debugging.

### Report / pricing

Open `report/index.html` (e.g. `python -m http.server` in the repo root, or `file://`), load a sessions file (URL param `?data=` or file picker), then check `$ Pricing` → Configured. Portkey sync needs network access; provider JSONs have CORS enabled.

Run the syntax and design checks with:

```bash
node tests/design-check.mjs --static
node tests/design-check.mjs --static --strict
node tests/visual.mjs
bash tests/run.sh
```

`node --check a.js b.js` only checks the first file, so use the bundled check in
`tests/design-check.mjs` for cross-file syntax and global-name collisions.

## Report design work

Before changing `report/index.html`, `report/css/**`, or visual report JS, read
`docs/design.md` and the pinned skill at `.claude/skills/apple-design/SKILL.md`.
Never edit `.claude/skills/apple-design/SKILL.md` or
`.agents/skills/apple-design/SKILL.md`.

Record the four-line design intent (human need, affected states, reused tokens,
accessibility behavior) before coding. Use tokens only; no raw colors or type
sizes outside `report/css/tokens.css`. Ship reduced-motion,
reduced-transparency, contrast, 44px touch, focus, and canvas-label behavior with
the component. The mobile breakpoint is 760 (`MOBILE_BREAKPOINT` in JS).

Run `node tests/design-check.mjs --static` after edits. For visual changes, also
run `node tests/visual.mjs` and review the artifacts in `tests/artifacts/`.
These checks are advisory and never block commit or merge. Exceptions belong in
`tests/design-baseline.json` with a reason and expiry.

## Key invariants

- **No npm dependencies** — the Node.js one-liner uses only built-in `fs` and `process`. Keep it that way.
- **Idempotent writes** — duplicate hook calls (streaming artifacts) must not produce duplicate log entries. The dedup check compares all four token fields.
- **`session_id` is the stable key** — not `$PPID`. The `session_id` from the hook payload survives `--resume`.
- **Stale context display** — when `used_percentage` is 0 and `last_ctx > 0`, show `last_ctx` with `~` suffix, not `0%`.
- **Compact detection** — compare cumulative totals to previous, not per-exchange totals. A compact resets cumulative totals to lower values.
- **Manual prices are sacred** — the Portkey sync must never overwrite a `source: 'manual'` entry, only refresh its metadata.
- **Pricing schema versioned** — `getPricingData()` migrates old blobs to version 2 in place, one-time.
- **One global `MAX_HISTORY`** — declared once in `portkey.js`; classic `<script>` tags share the global lexical environment, so redeclaring it in `pricing.js` throws a SyntaxError and kills both scripts. Never redeclare top-level `const`/`let` that another report script declares.
- **`normKey` lives in `pricing.js`** (Helpers section) but is used by `utils.js:findPrice` and `portkey.js:lookupModelPricing`. Keep it global.
- **`transcript` never rides the session delta** — it runs to megabytes per session and the serverless body limit is 4.5 MB, so a POST carrying it fails silently and the hook's cursor never advances. Three places strip it (`scripts/lib/build-api-delta.mjs`, `report/js/backfill-routed-models.mjs`, `report/js/migrate-to-db.mjs`); the pieces travel on `POST /api/transcript`, one batch per hook call, and the cursor advances only on a 2xx.
- **`transcript` is append-only, one piece per exchange** — the same shape the database keeps in `transcript_pieces`, so uploading is a copy with no re-rendering. Joining the pieces with a newline reproduces the body of the document `scripts/lib/export-transcript.mjs` renders for the whole file; `tests/run.sh` pins this byte for byte.
- **`scripts/` is code only; state never lives there in a normal install** — the hook resolves its state dir from `CLAUDE_USAGE_STATS_STATE_DIR`, falling back to its own folder. Run by hand from a clone (no variable set) it therefore writes `sessions.json` and friends next to itself; those names are in `.gitignore`. The wrapper the dotfiles installer generates always sets the variable, so an installed hook writes to `~/.claude/claude-usage-stats/`.
- **The `.sh` stays at `scripts/claude-usage-stats.sh`** — `dotfiles/install.sh` hard-codes that path in three places (clone detection, the `CLAUDE_USAGE_STATS_STATE_DIR` support guard, and the wrapper's `exec`), and the README publishes it as the install URL. Moving it breaks existing installs; the helper modules live in `scripts/lib/` and are resolved from `HOOK_DIR`, so they move with it.
- **Design contract first** — visual report changes follow `docs/design.md`; the Apple skill is pinned and must not be edited.