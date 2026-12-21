#!/usr/bin/env node
// Checks the automatic resync of unpriced models (autoResyncUnpriced, in
// report/js/portkey.js) against the real report sources.
//
// The behaviour under test is the interaction between the detector and the real
// syncPrices() engine: the _syncing guard, the `autoSyncTried` marker written
// BEFORE the sync fires (so a failed attempt can never loop), the marker
// surviving the v2 schema migration, and the refusal to fire when localStorage
// refuses to persist. tests/run.sh's REPORT UNIT TESTS re-implement helpers
// inline, which would pin none of that — so the report scripts are loaded whole
// into a vm context with only the browser globals they touch stubbed
// (localStorage, fetch, timers) and no `document`, which they guard for.
//
// Usage: node tests/report-pricing.mjs   (exit 1 on failure)

import fs from 'fs';
import path from 'path';
import vm from 'vm';
import { fileURLToPath } from 'url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = ['config.js', 'pricing.js', 'utils.js', 'portkey.js', 'loaders.js']
  .map(f => fs.readFileSync(path.join(ROOT, 'report', 'js', f), 'utf8'));

// ---- browser stubs ----
let failWrites = false;
const store = new Map();
const localStorage = {
  getItem: k => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => {
    if (failWrites) throw new Error('QuotaExceededError');
    store.set(k, String(v));
  },
  removeItem: k => { store.delete(k); },
};

let fetchImpl = () => Promise.resolve({ ok: false });
let fetchCalls = [];

const sandbox = {
  localStorage,
  console,
  AbortController,
  // Both timers are faked: the sync's 6h scheduler must not keep the process
  // alive, and the 15s fetch-abort timer must never fire mid-test.
  setTimeout: () => 0,
  clearTimeout: () => {},
  fetch: (url, opts) => { fetchCalls.push(String(url)); return fetchImpl(url, opts); },
  // loadJson's neighbours in the real page — R7 drives the real loadJson.
  renderAll: () => {},
  stopAutoRefresh: () => {},
  alert: () => {},
};

const ctx = vm.createContext(sandbox);
vm.runInContext(SRC.join('\n;\n') + `
;globalThis.__api = {
  autoResyncUnpriced,
  syncPrices,
  loadJson,
  getPricingData,
  setGlobalData: v => { globalData = v; },
  isSyncing: () => _syncing,
  setSyncing: v => { _syncing = v; },
};`, ctx, { filename: 'report-bundle.js' });
const api = ctx.__api;

// ---- helpers ----
// A Portkey bulk JSON in the shape the engine reads: `pricing_config.pay_as_you_go`
// with prices in cents per token (centsToMtok turns 0.0003 into $3/MTok).
const bulkFor = (name, cents) => ({
  [name]: { pricing_config: { pay_as_you_go: {
    request_token: { price: cents },
    response_token: { price: cents * 5 },
    cache_read_input_token: { price: cents / 10 },
    cache_write_input_token: { price: cents * 1.25 },
  } } },
});

const sessionsOf = (...names) => ({
  sessions: Object.fromEntries(names.map((n, i) => ['s' + i, { model: n, log: [] }])),
});

// No PROVIDER_HINTS keyword matches this name, so the slug-less lookup has
// exactly one candidate — the `openrouter` aggregate — i.e. one fetch per pass.
const ZORG = 'Zorgcorp Widget 9000';

function reset() {
  store.clear();
  fetchCalls = [];
  fetchImpl = () => Promise.resolve({ ok: false });
  failWrites = false;
  api.setGlobalData(null);
  api.setSyncing(false);
}

// Let every pending microtask run: a chain of awaits on already-resolved
// promises settles within one macrotask tick.
const drain = async (n = 5) => {
  for (let i = 0; i < n; i++) await new Promise(r => setImmediate(r));
};

const results = [];
function check(id, ok, detail) {
  results.push({ id, ok });
  if (ok) console.log('  ' + id + ': PASS');
  else console.error('  ' + id + ': FAIL' + (detail ? ' — ' + detail : ''));
}

// R1 — the first sight of an unpriced model marks it, fires the sync once, and
// the sync prices it from the bulk JSON.
reset();
fetchImpl = () => Promise.resolve({ ok: true, json: async () => bulkFor(ZORG, 0.0003) });
api.setGlobalData(sessionsOf(ZORG));
const fired1 = api.autoResyncUnpriced();
await drain();
const d1 = api.getPricingData();
check('R1', fired1 === true &&
            !!(d1.autoSyncTried || {})[ZORG] &&
            !!d1.prices[ZORG] && d1.prices[ZORG].source === 'portkey' && d1.prices[ZORG].input === 3 &&
            fetchCalls.length === 1,
  `fired=${fired1} calls=${fetchCalls.length} price=${JSON.stringify(d1.prices[ZORG])}`);

// R2 — a second check with nothing new neither fires nor fetches.
const fired2 = api.autoResyncUnpriced();
check('R2', fired2 === false && fetchCalls.length === 1, `fired=${fired2} calls=${fetchCalls.length}`);

// R3 — a check while a sync is in flight is skipped, and the half that matters:
// the skipped model is NOT marked, so the next check can still fire for it.
reset();
fetchImpl = () => new Promise(() => {});           // never settles → the sync stays in flight
const sess3 = sessionsOf('Quiet Model');
api.setGlobalData(sess3);
api.syncPrices(sess3.sessions);
const fired3 = api.autoResyncUnpriced();
const d3 = api.getPricingData();
check('R3', fired3 === false && api.isSyncing() === true && !(d3.autoSyncTried || {})['Quiet Model'],
  `fired=${fired3} syncing=${api.isSyncing()} tried=${JSON.stringify(d3.autoSyncTried || {})}`);
api.setSyncing(false);                             // leave the realm clean; the pending promise is abandoned

// R4 — the marker survives the v2 migration (the blob is rewritten in place
// whenever version !== 2), and a marked-but-still-unpriced model is not fired.
store.clear();
store.set('claude_usage_stats_pricing', JSON.stringify({
  version: 1,
  prices: { 'Sonnet 4.6': { input: 3, cacheRead: 0.3, cacheWrite: 3.75, output: 15 } },
  autoSyncTried: { 'Ghost Model': '2026-01-01T00:00:00.000Z' },
}));
const d4 = api.getPricingData();
check('R4', d4.version === 2 &&
            d4.prices['Sonnet 4.6'].source === 'legacy' &&
            (d4.autoSyncTried || {})['Ghost Model'] === '2026-01-01T00:00:00.000Z',
  `version=${d4.version} tried=${JSON.stringify(d4.autoSyncTried || {})}`);

fetchImpl = () => Promise.resolve({ ok: true, json: async () => bulkFor('Ghost Model', 0.001) });
fetchCalls = [];
api.setGlobalData(sessionsOf('Ghost Model'));
const fired4 = api.autoResyncUnpriced();
check('R4b', fired4 === false && fetchCalls.length === 0, `fired=${fired4} calls=${fetchCalls.length}`);

// R5 — a later data arrival marks only the models that are new, and the 24h
// bulk cache serves the second pass with no further fetch.
reset();
fetchImpl = () => Promise.resolve({ ok: true, json: async () => bulkFor('Alpha Model', 0.0002) });
api.setGlobalData(sessionsOf('Alpha Model'));
api.autoResyncUnpriced();
await drain();
const before = api.getPricingData().autoSyncTried || {};
fetchCalls = [];
api.setGlobalData(sessionsOf('Alpha Model', 'Zeta Model'));   // Zeta is new and absent from the bulk
const fired5 = api.autoResyncUnpriced();
await drain();
const after = api.getPricingData().autoSyncTried || {};
check('R5', fired5 === true &&
            before['Zeta Model'] === undefined &&
            !!after['Zeta Model'] &&
            after['Alpha Model'] === before['Alpha Model'] &&
            Object.keys(after).length === Object.keys(before).length + 1 &&
            fetchCalls.length === 0 &&
            api.getPricingData().prices['Zeta Model'] === undefined,
  `fired=${fired5} before=${JSON.stringify(Object.keys(before))} after=${JSON.stringify(Object.keys(after))} calls=${fetchCalls.length}`);

// R6 — when localStorage refuses writes the markers cannot persist, so the
// detector refuses to fire instead of firing on every single load.
reset();
failWrites = true;
fetchImpl = () => Promise.resolve({ ok: true, json: async () => bulkFor('Blocked Model', 0.0005) });
api.setGlobalData(sessionsOf('Blocked Model'));
const fired6 = api.autoResyncUnpriced();
check('R6', fired6 === false && fetchCalls.length === 0, `fired=${fired6} calls=${fetchCalls.length}`);
failWrites = false;

// R7 — a data load runs exactly ONE sync, and it is the detector's: loadJson
// checks before it kicks off, so kickoffSync's own call is dropped by the
// engine's guard. This is what pins that order — with the check after the
// kickoff, every load would find a sync in flight, never mark, and never fire.
reset();
fetchImpl = () => new Promise(() => {});           // hold the fired sync in flight
api.loadJson(JSON.stringify(sessionsOf(ZORG)));
const d7 = api.getPricingData();
check('R7', fetchCalls.length === 1 && !!(d7.autoSyncTried || {})[ZORG],
  `calls=${fetchCalls.length} tried=${JSON.stringify(d7.autoSyncTried || {})}`);
api.setSyncing(false);

// ---- report ----
const failed = results.filter(r => !r.ok);
if (failed.length) {
  console.error(`report-pricing: ${failed.length}/${results.length} failed (${failed.map(r => r.id).join(', ')})`);
  process.exit(1);
}
console.log(`report-pricing: ok (${results.length} checks)`);
