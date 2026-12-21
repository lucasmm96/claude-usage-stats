// ==== Portkey auto-pricing (v2) ====
// Reads/writes same localStorage as pricing.js: 'claude_usage_stats_pricing'
// Depends on global getPricingData()/savePricingData() from pricing.js being loaded first.

const PORTKEY_TTL_MS = 24 * 60 * 60 * 1000;   // 24h bulk JSON cache
const SYNC_INTERVAL_MS = 6 * 60 * 60 * 1000;  // 6h sync interval
const MAX_HISTORY = 50;
const PORTKEY_CACHE_KEY = 'claude_usage_stats_portkey_cache';

// Aggregate provider used as last-resort fallback when the primary guess misses.
const PORTKEY_AGGREGATE = 'openrouter';

let _syncing = false;
let _syncTimer = null;

// ---- tiny wrappers (avoid ordering dependency) ----
function _getPricingData() {
  return typeof getPricingData === 'function' ? getPricingData() : null;
}
function _savePricingData(data) {
  if (typeof savePricingData === 'function') savePricingData(data);
}

// ---- Provider bulk fetch ----
const PORTKEY_PROVIDER_URL = provider => `https://configs.portkey.ai/pricing/${provider}.json`;

async function fetchProviderJson(provider) {
  let cache = {};
  try { cache = JSON.parse(localStorage.getItem(PORTKEY_CACHE_KEY) || '{}'); } catch(e) {}
  const cached = cache[provider];
  if (cached && Date.now() - cached.at < PORTKEY_TTL_MS) return cached.data;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  try {
    const res = await fetch(PORTKEY_PROVIDER_URL(provider), {headers: {'Accept': 'application/json'}, signal: ctrl.signal});
    if (!res.ok) return null;
    const data = await res.json();
    cache[provider] = {data, at: Date.now()};
    try { localStorage.setItem(PORTKEY_CACHE_KEY, JSON.stringify(cache)); } catch(e) {}
    return data;
  } catch(e) {
    console.warn('[portkey] bulk fetch failed for', provider, e.message);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// ---- Strip Claude Code's variant qualifiers from a display name ----
// Claude Code appends suffixes that no pricing key carries, e.g.
// "Opus 4.6 (1M context)" / "Sonnet 4.6 (1M context)" for the long-context
// variants. Their tokens ("context", "1m") match nothing in the pricing keys,
// so token containment fails and the model is stranded unpriced — even though
// the base name resolves cleanly to `claude-opus-4-6`. Strip the qualifier and
// let the base name drive matching. Applied where the display name *is* the
// lookup key, never to a slug-derived key (a real pricing id).
function stripVariantQualifiers(name) {
  let n = String(name || '');
  if (!n) return n;
  // Parenthesised/bracketed/bare context qualifiers: (1M context), [200K context], 1M context
  n = n.replace(/[([{]?\s*\d+(?:\.\d+)?\s*[km]\s+context\s*[)\]}?]/gi, ' ');
  // Any remaining parenthesised group that only restates the context window.
  n = n.replace(/[([{]\s*[^)\]}]*context[^)\]}]*[)\]}]/gi, ' ');
  return n.replace(/\s+/g, ' ').trim();
}

// ---- Model pricing lookup from bulk data ----
// Exact key match, then normalized exact, then normalized containment
// (e.g. "claude-sonnet-4-6" vs "claude-sonnet-4-6-20261101"); longest match wins.
function lookupModelPricing(bulkData, modelName, freeHint) {
  if (!bulkData) return null;
  // Variant qualifiers are stripped only when the name is the lookup target
  // itself, i.e. a display name — a slug-derived modelKey never has them.
  const lookupName = stripVariantQualifiers(modelName) || modelName;
  let entry = bulkData[modelName] || bulkData[lookupName];
  if (!entry) {
    const nk = normKey(lookupName);
    if (nk) {
      for (const k of Object.keys(bulkData)) {
        if (normKey(k) === nk) { entry = bulkData[k]; break; }
      }
      if (!entry) {
        // Fuzzy: pick the longest key whose normalized form matches the name,
        // either by whole-string containment (>=6 chars) or by token containment
        // (every >=3-char word of the raw name appears in the key). "free" names
        // must resolve to ":free" variants so a Free model never gets a paid price.
        // Note: tokens come from the RAW lowercase name (not normKey), because
        // normKey collapses separators and merges words ("nvidia nemotron" →
        // "nvidianemotron"), which breaks token matching.
        const nameFree = /free/.test(nk) || !!freeHint;
        const nameTok = (lookupName.toLowerCase().match(/[a-z]{3,}|\d{3,}/g) || [])
          .filter(t => t.length >= 3);
        let best = null, bestLen = 0;
        for (const k of Object.keys(bulkData)) {
          const n = normKey(k);
          if (!n) continue;
          if (nameFree && !/free/.test(n)) continue;
          const shorter = n.length < nk.length ? n : nk;
          const longer  = n.length < nk.length ? nk : n;
          const ok = (shorter.length >= 6 && longer.includes(shorter)) ||
                     (nameTok.length >= 2 && nameTok.every(t => n.includes(t)));
          if (ok && n.length > bestLen) { best = bulkData[k]; bestLen = n.length; }
        }
        entry = best;
      }
    }
  }
  if (!entry) return null;
  const config = entry?.pricing_config?.pay_as_you_go;
  if (!config) return null;
  return {
    key: Object.keys(bulkData).find(k => bulkData[k] === entry),
    values: {
      input:      config.request_token?.price ?? null,
      output:     config.response_token?.price ?? null,
      cacheRead:  config.cache_read_input_token?.price ?? null,
      cacheWrite: config.cache_write_input_token?.price ?? null,
    }
  };
}

// ---- Slug resolution (strip :free/:beta/:nitro, extract provider/model) ----
function resolveSlug(slug) {
  if (!slug) return null;
  let clean = slug.replace(/:free|:beta|:nitro$/, '');
  const parts = clean.split('/');
  return { provider: (parts[0] || '').toLowerCase(), modelName: parts.slice(1).join('/') || '' };
}

// ---- Free-model detection ----
// "(Free)" display names, the "openrouter/free" auto-router, and ":free" slug
// variants are price $0 by rule. The display name is authoritative: router
// sessions pair entry names with stale session slugs (_state.real_model is the
// last model seen, not the entry's), and Portkey configs can carry paid prices
// under ":free" keys.
function isFreeModel(commName, slug) {
  const name = String(commName || '').toLowerCase();
  return name === 'openrouter/free' ||
         /\(free\)/.test(name) ||
         /\(grátis\)/.test(name) ||
         /\(gratis\)/.test(name) ||
         (typeof slug === 'string' && /:free$/.test(slug));
}

// ---- Commercial name → provider hint ----
// Keywords matched longest-first against the lowercased commercial name.
// Covers common families; 'openrouter' aggregate is tried as a final fallback regardless.
const PROVIDER_HINTS = [
  ['claude', 'anthropic'], ['anthropic', 'anthropic'], ['sonnet', 'anthropic'],
  ['opus', 'anthropic'], ['haiku', 'anthropic'], ['fable', 'anthropic'],
  ['openai', 'openai'], ['gpt', 'openai'], ['o1-', 'openai'], ['o3-mini', 'openai'],
  ['codex', 'openai'], ['davinci', 'openai'],
  ['gemini', 'google'], ['google', 'google'],
  ['deepseek', 'deepseek'], ['grok', 'xai'], ['xai', 'xai'],
  ['llama', 'meta'], ['meta', 'meta'],
  ['nemotron', 'nvidia'], ['nvidia', 'nvidia'],
  ['mistral', 'mistral'], ['mixtral', 'mistral'], ['codestral', 'mistral'],
  ['qwen', 'qwen'], ['kimi', 'moonshot'], ['moonshot', 'moonshot'],
  ['perplexity', 'perplexity'], ['sonar', 'perplexity'],
  ['cohere', 'cohere'], ['command r', 'cohere'], ['command-r', 'cohere'],
  ['dbrx', 'databricks'], ['databricks', 'databricks'],
  ['nova', 'amazon'], ['amazon', 'amazon'],
];
function hintProvider(name) {
  if (!name) return null;
  const low = name.toLowerCase();
  for (const [kw, provider] of PROVIDER_HINTS) {
    if (kw.length <= low.length && low.includes(kw)) return provider;
  }
  return null;
}

// ---- Cents per token → $/MTok (API returns cents/token; $/MTok = cents * 1e4) ----
function centsToMtok(c) {
  if (typeof c !== 'number' || !isFinite(c)) return null;
  return Number((c * 1e4).toFixed(4));
}

// ---- Collect resolution candidates for a commercial model name ----
// Returns [{provider, modelKey}] in priority order, deduplicated.
function candidatesFor(commName, slug) {
  const out = [];
  const seen = new Set();
  const add = (provider, modelKey) => {
    if (!provider || !modelKey || seen.has(provider + '|' + modelKey)) return;
    seen.add(provider + '|' + modelKey);
    out.push({ provider, modelKey });
  };
  const sl = slug ? resolveSlug(slug) : null;
  if (sl) add(sl.provider, sl.modelName);        // 1: exact slug (best)
  const hint = hintProvider(commName);
  if (hint) add(hint, commName);                  // 2: guessed provider (name is the slug)
  add(PORTKEY_AGGREGATE, commName);               // 3: aggregate fallback
  return out;
}

// ---- Main sync engine ----
async function syncPrices(sessions) {
  if (_syncing) return;
  _syncing = true;

  // 1. Collect model targets: session model + every entry model (multi-model sessions)
  const targets = [];
  const seenNames = new Set();
  for (const sess of Object.values(sessions || {})) {
    if (!sess) continue;
    const slug = (sess._state && sess._state.real_model) || null;
    const names = [sess.model || ''];
    for (const e of (Array.isArray(sess.log) ? sess.log : [])) {
      if (!e.event && e.model) names.push(e.model);
    }
    for (const commName of names) {
      if (!commName || seenNames.has(commName)) continue;
      seenNames.add(commName);
      targets.push({ commName, slug });
    }
  }

  // 2. Sync each target through its candidate providers
  const data = _getPricingData();
  if (!data) { _syncing = false; return; }
  let changed = false;

  for (const t of targets) {
    const cands = candidatesFor(t.commName, t.slug);
    let found = null, usedCand = null;
    for (const c of cands) {
      const bulk = await fetchProviderJson(c.provider);
      if (!bulk) continue;
      const pricing = lookupModelPricing(bulk, c.modelKey, isFreeModel(t.commName, t.slug));
      if (pricing !== null) { found = pricing; usedCand = c; break; }
    }

    if (!found) {
      // Not found anywhere → mark autoFailed. Existing values are kept so a
      // possible manual-story entry is never destroyed, but a free model must
      // not stay frozen at a wrong paid price from an older pipeline run.
      const existing = data.prices[t.commName];
      if (existing) {
        existing.autoFailed = true;
        existing.lastAttemptAt = new Date().toISOString();
        if (existing.source !== 'manual' && isFreeModel(t.commName, t.slug)) {
          const nowISO = new Date().toISOString();
          if (existing.input || existing.output || existing.cacheRead || existing.cacheWrite) {
            existing.history = existing.history || [];
            if (existing.history.length >= MAX_HISTORY) existing.history = existing.history.slice(-MAX_HISTORY + 1);
            existing.history.push({
              at: nowISO,
              input: existing.input, cacheRead: existing.cacheRead, cacheWrite: existing.cacheWrite, output: existing.output,
              source: existing.source || 'portkey'
            });
            existing.input = 0; existing.cacheRead = 0; existing.cacheWrite = 0; existing.output = 0;
          }
          // $0 is the correct price for a free model by rule, not a failure.
          existing.autoFailed = false;
          existing.syncAt = nowISO;
        }
        changed = true;
      }
      _savePricingData(data);
      continue;
    }

    const v = found.values;
    let mtInput = centsToMtok(v.input) ?? 0;
    let mtOutput = centsToMtok(v.output) ?? 0;
    let mtCacheR = centsToMtok(v.cacheRead) ?? 0;
    let mtCacheW = centsToMtok(v.cacheWrite) ?? 0;
    // Free models cost $0 by rule, whatever the matched config says. Checked
    // again here (on top of the lookup guard) because the fuzzy guard only sees
    // the slug-derived key, while the "(Free)" mark lives on the display name.
    const matchedKey = found.key || usedCand.modelKey;
    const modelFree = isFreeModel(t.commName, t.slug) || /:free$/.test(matchedKey || '');
    if (modelFree) { mtInput = 0; mtOutput = 0; mtCacheR = 0; mtCacheW = 0; }
    const portkeyId = `${usedCand.provider}/${matchedKey}`;
    const nowISO = new Date().toISOString();

    if (!data.prices[t.commName]) {
      // new entry
      data.prices[t.commName] = {
        input: mtInput, output: mtOutput, cacheRead: mtCacheR, cacheWrite: mtCacheW,
        source: 'portkey',
        portkeyId,
        syncAt: nowISO,
        lastAttemptAt: null,
        autoFailed: false,
        history: [{ at: nowISO, input: mtInput, cacheRead: mtCacheR, cacheWrite: mtCacheW, output: mtOutput, source: 'portkey' }]
      };
      changed = true;
      _savePricingData(data);
      continue;
    }

    const existing = data.prices[t.commName];
    // manual prices are never overwritten — only refresh metadata
    if (existing.source === 'manual') {
      if (existing.autoFailed) existing.autoFailed = false;
      existing.lastAttemptAt = existing.lastAttemptAt || nowISO;
      existing.syncAt = nowISO;
      existing.portkeyId = portkeyId;
      _savePricingData(data);
      continue;
    }

    const valueChanged = existing.input !== mtInput || existing.output !== mtOutput ||
                         existing.cacheRead !== mtCacheR || existing.cacheWrite !== mtCacheW;
    if (valueChanged) {
      existing.history = existing.history || [];
      if (existing.history.length >= MAX_HISTORY) existing.history = existing.history.slice(-MAX_HISTORY + 1);
      existing.history.push({
        at: nowISO,
        input: existing.input, cacheRead: existing.cacheRead, cacheWrite: existing.cacheWrite, output: existing.output,
        source: existing.source || 'portkey'
      });
      existing.input = mtInput; existing.output = mtOutput;
      existing.cacheRead = mtCacheR; existing.cacheWrite = mtCacheW;
      changed = true;
    }
    existing.syncAt = nowISO;
    existing.portkeyId = portkeyId;
    existing.autoFailed = false;
    if (existing.source !== 'portkey') existing.source = 'portkey';
    _savePricingData(data);
  }

  _syncing = false;
  // Re-render so freshly auto-populated prices reflect immediately
  if (changed && typeof renderAll === 'function' && typeof globalData !== 'undefined' && globalData) {
    renderAll();
    if (typeof updatePricingButton === 'function') updatePricingButton();
  }
  scheduleSync();
}

// ---- Scheduler ----
function scheduleSync() {
  if (_syncTimer) clearTimeout(_syncTimer);
  const jitter = Math.floor(Math.random() * 15 * 60 * 1000); // 0-15min jitter
  const delay = SYNC_INTERVAL_MS + jitter;
  _syncTimer = setTimeout(() => {
    if (globalData && globalData.sessions) syncPrices(globalData.sessions);
    scheduleSync(); // reschedule after fire
  }, delay);
}

// ---- Kickoff after data load ----
function kickoffSync() {
  if (globalData && globalData.sessions) {
    syncPrices(globalData.sessions);
  }
}

// ---- Auto-resync on first sight of an unpriced model ----
// Same engine as the modal's "Resync prices" button, fired automatically the
// first time a model appears with no price at all (its costs would fall back to
// _default). The name is recorded in the pricing blob's `autoSyncTried` BEFORE
// the sync runs, so a failed attempt is never retried automatically — the 6h
// timer and the button remain the retry paths. The marker rides the pricing
// blob, so "Clear all" resets it; removing a single model's price keeps it, so a
// hand-deleted price is not silently fetched back.
function autoResyncUnpriced() {
  if (_syncing) return false;                // a sync in flight already attempts every target
  if (typeof findPrice !== 'function' || typeof extractModelsFromLog !== 'function') return false;
  if (!globalData || !globalData.sessions) return false;
  const data = _getPricingData();
  if (!data || !data.prices) return false;
  const tried = data.autoSyncTried = data.autoSyncTried || {};
  const fresh = [];
  for (const name of extractModelsFromLog(globalData.sessions)) {
    if (!name || tried[name]) continue;
    if (findPrice(name, data) !== null) continue;   // priced, exactly or fuzzily
    fresh.push(name);
  }
  if (!fresh.length) return false;           // nothing new → silent no-op
  const nowISO = new Date().toISOString();
  for (const name of fresh) tried[name] = nowISO;
  _savePricingData(data);
  // Storage blocked → the markers did not persist; firing anyway would re-fire
  // on every load, so refuse instead.
  const verify = _getPricingData();
  if (!verify || !verify.autoSyncTried || !fresh.every(n => verify.autoSyncTried[n])) return false;
  syncPrices(globalData.sessions).catch(() => {});  // fire-and-forget; the engine guards concurrency
  return true;
}