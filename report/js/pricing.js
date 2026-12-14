// ---- Pricing storage format ----
// New: { "prices": { "Sonnet 4.6": { input, cacheRead, cacheWrite, output }, ... }, "_default": { ... } }
// Old (legacy): root level LS_PRICE_INPUT, LS_PRICE_CACHE_READ, etc
// Note: MAX_HISTORY is declared once in portkey.js (global lexical env).
function migrateOldPrices() {
  try {
    const rawIn  = localStorage.getItem(LS_PRICE_INPUT);
    const rawCR  = localStorage.getItem(LS_PRICE_CACHE_READ);
    const rawCW  = localStorage.getItem(LS_PRICE_CACHE_WRITE);
    const rawOut = localStorage.getItem(LS_PRICE_OUTPUT);
    if (rawIn === null && rawCR === null && rawCW === null && rawOut === null) return false;
    const data = getPricingData();
    data._default = {
      input: parseFloat(rawIn) || 0,
      cacheRead: parseFloat(rawCR) || 0,
      cacheWrite: parseFloat(rawCW) || 0,
      output: parseFloat(rawOut) || 0,
    };
    savePricingData(data);
    localStorage.removeItem(LS_PRICE_INPUT);
    localStorage.removeItem(LS_PRICE_CACHE_READ);
    localStorage.removeItem(LS_PRICE_CACHE_WRITE);
    localStorage.removeItem(LS_PRICE_OUTPUT);
    return true;
  } catch(e) { return false; }
}

function getPricingData() {
  try {
    const raw = localStorage.getItem('claude_usage_stats_pricing');
    if (!raw) return { prices: {}, _default: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 } };
    let data = JSON.parse(raw);
    // Ensure _default exists
    if (!data._default) data._default = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
    // V2 schema injection (one-time)
    if (data.version !== 2) {
      for (const k of Object.keys(data.prices || {})) {
        const v = data.prices[k];
        if (!v || typeof v !== 'object') { delete data.prices[k]; continue; }
        if (v.source === undefined) v.source = 'legacy';
        if (v.syncAt === undefined) v.syncAt = null;
        if (v.lastAttemptAt === undefined) v.lastAttemptAt = null;
        if (v.autoFailed === undefined) v.autoFailed = false;
        if (!Array.isArray(v.history)) v.history = [];
        if (v.history.length > MAX_HISTORY) v.history = v.history.slice(-MAX_HISTORY);
      }
      data.version = 2;
      try { localStorage.setItem('claude_usage_stats_pricing', JSON.stringify(data)); } catch(e) {}
    }
    return data;
  } catch(e) { return { prices: {}, _default: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 } }; }
}

function savePricingData(data) {
  try {
    localStorage.setItem('claude_usage_stats_pricing', JSON.stringify(data));
  } catch(e) {}
}

function getPricing() {
  migrateOldPrices();
  const data = getPricingData();
  const isEmpty = Object.keys(data.prices).length === 0 &&
    (data._default.input === 0 && data._default.cacheRead === 0 &&
     data._default.cacheWrite === 0 && data._default.output === 0);
  return isEmpty ? null : data;
}

function calcCost(sessions, pricingData) {
  let cost = 0;
  for (const s of sessions) {
    const log = dedupe(s.log || []);
    for (const e of log) {
      if (e.event) continue;
      const mp = entryModelPrice(e, s.model, pricingData);
      cost += (e.input_tokens       || 0) / 1e6 * mp.input;
      cost += (e.cache_read_tokens  || 0) / 1e6 * mp.cacheRead;
      cost += (e.cache_write_tokens || 0) / 1e6 * mp.cacheWrite;
      cost += (e.output_tokens      || 0) / 1e6 * mp.output;
    }
  }
  return cost;
}

function calcUnpricedTokens(sessions, pricingData) {
  let unpriced = 0;
  const defaultPrice = pricingData._default;
  const defaultIsEmpty = defaultPrice.input === 0 && defaultPrice.cacheRead === 0 &&
                         defaultPrice.cacheWrite === 0 && defaultPrice.output === 0;
  for (const s of sessions) {
    const log = dedupe(s.log || []);
    for (const e of log) {
      if (e.event) continue;
      const key = e.model || s.model || '';
      const hasPrice = findPrice(key, pricingData) !== null;
      if (!hasPrice && defaultIsEmpty) {
        unpriced += (e.input_tokens || 0) + (e.cache_read_tokens || 0) +
                    (e.cache_write_tokens || 0) + (e.output_tokens || 0);
      }
    }
  }
  return unpriced;
}

function extractModelsFromLog(sessions) {
  const models = new Set();
  for (const s of Object.values(sessions)) {
    if (s.model) models.add(s.model);
    for (const e of (Array.isArray(s.log) ? s.log : [])) {
      if (!e.event && e.model) models.add(e.model);
    }
  }
  return Array.from(models).sort();
}

function groupModelsByFamily(models) {
  const families = { Sonnet: [], Opus: [], Haiku: [], Fable: [], Other: [] };
  for (const m of models) {
    if (m.includes('Sonnet')) families.Sonnet.push(m);
    else if (m.includes('Opus')) families.Opus.push(m);
    else if (m.includes('Haiku')) families.Haiku.push(m);
    else if (m.includes('Fable')) families.Fable.push(m);
    else families.Other.push(m);
  }
  return Object.entries(families).filter(([, v]) => v.length > 0);
}

function fmtCost(usd) {
  if (usd >= 1000) return '$' + (usd / 1000).toFixed(1) + 'k';
  return '$' + usd.toFixed(2);
}

// ---- Pricing modal (multi-model) ----
// Text glyph, not an SVG: <option> can only hold plain text, so a red-highlighted
// warning sign is the one way to mark unpriced models inside the native dropdown.
const UNPRICED_GLYPH = '⚠';
let _pricingModalTrigger = null;
function openPricingModal() {
  if (!globalData) return;
  _pricingModalTrigger = document.activeElement;
  const allModels = extractModelsFromLog(globalData.sessions);
  const grouped = groupModelsByFamily(allModels);
  const data = getPricingData();

  const select = document.getElementById('p-model-select');
  select.innerHTML = '';

  for (const [family, models] of grouped) {
    const optg = document.createElement('optgroup');
    optg.label = family;
    for (const m of models) {
      const opt = document.createElement('option');
      opt.value = m;
      if (data.prices[m] !== undefined) {
        opt.textContent = `${m} — $${data.prices[m].input}/MTok`;
      } else {
        // Unpriced models carry a warning glyph so the dropdown flags them at a glance.
        opt.textContent = `${UNPRICED_GLYPH} ${m}`;
        opt.classList.add('opt-unpriced');
        opt.title = 'No price set — costs for this model fall back to $0';
      }
      optg.appendChild(opt);
    }
    select.appendChild(optg);
  }

  const optg = document.createElement('optgroup');
  optg.label = 'Add new';
  const opt = document.createElement('option');
  opt.value = '__new__';
  opt.textContent = 'Other / Add manually';
  optg.appendChild(opt);
  select.appendChild(optg);

  // Default to the "add manually" state — never preload an existing model's price
  select.value = '__new__';
  loadModelPrices();
  updateUnpricedBadge();

  const hasPricing = Object.keys(data.prices).length > 0;
  document.getElementById('p-clear-btn').style.display = hasPricing ? 'inline-flex' : 'none';

  rebuildConfiguredList(data);
  switchPricingTab('prices');

  document.getElementById('pricing-modal-overlay').classList.add('open');
  select.focus();
}

function setFieldsDisabled(disabled) {
  ['p-input', 'p-cr', 'p-cw', 'p-output'].forEach(id => {
    const el = document.getElementById(id);
    el.disabled = disabled;
    if (disabled) el.value = '0';
  });
}

function onFreeToggle() {
  const checked = document.getElementById('p-free-cb').checked;
  setFieldsDisabled(checked);
}

function loadModelPrices() {
  const select = document.getElementById('p-model-select');
  const modelName = select.value;
  const data = getPricingData();

  const freeField = document.getElementById('p-free-field');
  const freeCb    = document.getElementById('p-free-cb');

  select.classList.toggle('has-unpriced-selection',
    modelName !== '__new__' && data.prices[modelName] === undefined);

  if (modelName === '__new__') {
    document.getElementById('p-model-name-field').style.display = '';
    document.getElementById('p-model-name').value = '';
    document.getElementById('p-model-name').focus();
    document.getElementById('p-model-display-field').style.display = 'none';
    freeField.style.display = '';
    freeCb.checked = false;
    setFieldsDisabled(false);
    document.getElementById('p-input').value  = '';
    document.getElementById('p-cr').value     = '';
    document.getElementById('p-cw').value     = '';
    document.getElementById('p-output').value = '';
  } else {
    document.getElementById('p-model-name-field').style.display = 'none';
    document.getElementById('p-model-display-field').style.display = '';
    document.getElementById('p-model-display').textContent = modelName;
    freeField.style.display = '';
    const price = data.prices[modelName];
    const isFree = price !== undefined &&
      price.input === 0 && price.cacheRead === 0 &&
      price.cacheWrite === 0 && price.output === 0;
    freeCb.checked = isFree;
    setFieldsDisabled(isFree);
    document.getElementById('p-input').value  = price ? (price.input  || '') : '';
    document.getElementById('p-cr').value     = price ? (price.cacheRead  || '') : '';
    document.getElementById('p-cw').value     = price ? (price.cacheWrite || '') : '';
    document.getElementById('p-output').value = price ? (price.output || '') : '';
  }
}

function updateUnpricedBadge() {
  if (!globalData) return;
  const select = document.getElementById('p-model-select');
  if (!select) return;
  const data = getPricingData();
  let unpricedCount = 0;
  for (const opt of select.options) {
    if (opt.value === '__new__') continue;
    const hasPrice = data.prices[opt.value] !== undefined;
    if (hasPrice) {
      opt.textContent = `${opt.value} — $${data.prices[opt.value].input}/MTok`;
      opt.classList.remove('opt-unpriced');
      opt.removeAttribute('title');
    } else {
      opt.textContent = `${UNPRICED_GLYPH} ${opt.value}`;
      opt.classList.add('opt-unpriced');
      opt.title = 'No price set — costs for this model fall back to $0';
      unpricedCount++;
    }
  }
  const field = select.closest('.field');
  if (!field) return;
  let badge = field.querySelector('.unpriced-badge');
  if (!badge) {
    badge = document.createElement('span');
    badge.className = 'unpriced-badge';
    field.querySelector('label').appendChild(badge);
  }
  badge.textContent = unpricedCount > 0 ? `${unpricedCount} unpriced` : '';
  badge.hidden = unpricedCount === 0;
}

function rebuildConfiguredList(data) {
  const list = document.getElementById('p-configured-list');
  list.innerHTML = '';
  // The remove button carries its model in a data attribute rather than in an
  // inline onclick. A model name is text out of the log, and building JavaScript
  // out of it means escaping for two parsers at once — the HTML attribute and
  // the JS string literal — and having to get both right. Bound once: this list
  // is rebuilt on every render, and a listener added per rebuild would fire once
  // per rebuild.
  if (!list.dataset.bound) {
    list.dataset.bound = '1';
    list.addEventListener('click', (e) => {
      const btn = e.target.closest('.btn-remove');
      if (btn) removeModel(btn.dataset.model);
    });
  }
  const head = document.createElement('div');
  head.className = 'price-grid-head';
  head.innerHTML = `<span>Model</span><span class="num">Input</span><span class="num">Cache rd</span><span class="num">Cache wr</span><span class="num">Output</span><span>Sync</span><span></span>`;
  list.appendChild(head);
  for (const [model, price] of Object.entries(data.prices)) {
    const item = document.createElement('div');
    item.className = 'price-item';
    const src = price.source || 'legacy';
    // Inline source icon in the configured list (SVG, one stroke language).
    const isManual = src === 'manual' || src === 'legacy';
    const srcIcon = isManual ? ICONS.edit : (price.autoFailed ? ICONS.warning : ICONS.check);
    const srcCls = isManual ? 'src-manual' : (price.autoFailed ? 'src-fail' : 'src-auto');
    const srcTitle = src === 'manual' ? 'Manual price'
      : price.autoFailed ? 'Auto-population failed (not found on Portkey)'
      : src === 'portkey' ? 'Auto-populated from Portkey'
      : 'Legacy (set before Portkey sync)';
    const syncLabel = price.syncAt ? new Date(price.syncAt).toLocaleString(UI_LOCALE, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : 'never';
    item.innerHTML = `
      <span class="p-name" title="${esc(model)}"><span class="p-src ${srcCls}" title="${srcTitle}">${srcIcon}</span><strong>${esc(model)}</strong></span>
      <span class="num">${price.input}</span>
      <span class="num">${price.cacheRead}</span>
      <span class="num">${price.cacheWrite}</span>
      <span class="num">${price.output}</span>
      <span class="price-meta" title="Last sync: ${syncLabel}">${syncLabel}</span>
      <button class="btn-remove" title="Remove" data-model="${esc(model)}">${ICONS.close}</button>
    `;
    list.appendChild(item);
  }
  const count = Object.keys(data.prices).length;
  const badge = document.getElementById('p-tab-count');
  if (badge) badge.textContent = count ? ' (' + count + ')' : '';
}

function removeModel(modelName) {
  const data = getPricingData();
  const removed = data.prices[modelName];
  if (removed === undefined) return;
  delete data.prices[modelName];
  savePricingData(data);
  updatePricingButton();
  rebuildConfiguredList(data);
  const select = document.getElementById('p-model-select');
  select.value = '__new__';
  loadModelPrices();
  updateUnpricedBadge();
  if (globalData) renderAll();

  showUndoToast('Price removed for ' + modelName, () => {
    const restored = getPricingData();
    restored.prices[modelName] = removed;
    savePricingData(restored);
    updatePricingButton();
    rebuildConfiguredList(restored);
    select.value = modelName;
    loadModelPrices();
    updateUnpricedBadge();
    if (globalData) renderAll();
  });
}

let _toastTimer = null;

function hideToast() {
  const toast = document.getElementById('toast');
  if (!toast) return;
  toast.classList.remove('show');
  toast.innerHTML = '';
}

function showUndoToast(message, onUndo) {
  const toast = document.getElementById('toast');
  if (!toast) return;
  toast.innerHTML = '';
  const text = document.createElement('span');
  text.textContent = message;
  const action = document.createElement('button');
  action.type = 'button';
  action.className = 'toast-action';
  action.textContent = 'Undo';
  action.onclick = () => {
    hideToast();
    onUndo();
  };
  toast.appendChild(text);
  toast.appendChild(action);
  toast.classList.add('show');
  clearTimeout(_toastTimer);
  _toastTimer = setTimeout(hideToast, 6000);
}

function closePricingModal() {
  document.getElementById('pricing-modal-overlay').classList.remove('open');
  if (_pricingModalTrigger && document.contains(_pricingModalTrigger)) _pricingModalTrigger.focus();
  _pricingModalTrigger = null;
}

function switchPricingTab(name) {
  for (const tab of ['prices', 'configured']) {
    const active = tab === name;
    document.getElementById('p-tab-' + tab).classList.toggle('active', active);
    const btn = document.getElementById('p-tab-btn-' + tab);
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', active ? 'true' : 'false');
  }
}

function updatePricingButton() {
  const btn = document.getElementById('pricing-btn');
  if (!btn) return;
  if (getPricing()) {
    btn.innerHTML = ICONS.pricing + 'Pricing' + ICONS.check;
    btn.classList.add('btn-connected');
  } else {
    btn.innerHTML = ICONS.pricing + 'Pricing';
    btn.classList.remove('btn-connected');
  }
}

function savePrices() {
  const select = document.getElementById('p-model-select');
  const pIn  = parseFloat(document.getElementById('p-input').value) || 0;
  const pCR  = parseFloat(document.getElementById('p-cr').value) || 0;
  const pCW  = parseFloat(document.getElementById('p-cw').value) || 0;
  const pOut = parseFloat(document.getElementById('p-output').value) || 0;

  let modelName = select.value;
  if (modelName === '__new__') {
    modelName = document.getElementById('p-model-name').value.trim();
    if (!modelName) { alert('Model name is required'); return; }
  }

  const data = getPricingData();
  const existing = data.prices[modelName];
  data.prices[modelName] = {
    input: pIn, cacheRead: pCR, cacheWrite: pCW, output: pOut,
    source: 'manual', syncAt: null, lastAttemptAt: null, autoFailed: false,
    history: existing && Array.isArray(existing.history) ? existing.history : []
  };
  savePricingData(data);
  updatePricingButton();

  select.value = modelName;
  loadModelPrices();
  rebuildConfiguredList(data);
  updateUnpricedBadge();
  if (globalData) renderAll();
}

function clearPrices() {
  if (!confirm('Remove all saved pricing from this browser?')) return;
  try {
    localStorage.removeItem('claude_usage_stats_pricing');
  } catch(e) {}
  updatePricingButton();
  closePricingModal();
  if (globalData) renderAll();
}

// ---- Manual resync via Portkey (button in the pricing modal) ----
let _resyncing = false;
async function resyncPrices() {
  if (_resyncing || !globalData || typeof syncPrices !== 'function') return;
  _resyncing = true;
  const btn = document.getElementById('p-resync-btn');
  const status = document.getElementById('p-resync-status');
  if (btn) { btn.disabled = true; btn.textContent = 'Resyncing…'; }
  if (status) status.textContent = 'Fetching prices from Portkey…';
  try {
    await syncPrices(globalData.sessions);
    const t = new Date().toLocaleTimeString(UI_LOCALE, { hour: '2-digit', minute: '2-digit' });
    if (status) status.textContent = 'Done at ' + t;
    rebuildConfiguredList(getPricingData());
    updateUnpricedBadge();
    loadModelPrices();
  } catch (e) {
    if (status) status.textContent = 'Sync failed: ' + e.message;
  } finally {
    if (btn) { btn.disabled = false; btn.innerHTML = ICONS.resync + 'Resync prices (Portkey)'; }
    _resyncing = false;
  }
}

// ---- Helpers ----
// Normalize a name for matching: lowercase, drop non-alphanumeric.
// Used by findPrice (utils.js) and by the Portkey model lookup (portkey.js).
function normKey(s) {
  return String(s).toLowerCase().replace(/[^a-z0-9]/g, '');
}

// Events (only in browser)
if (typeof document !== 'undefined') {
  document.addEventListener('DOMContentLoaded', () => {
    const select = document.getElementById('p-model-select');
    if (select) select.addEventListener('change', loadModelPrices);
  });
}

// Overlay click dismissal (only in browser). Focus trapping for every modal is
// wired once in main.js.
if (typeof document !== 'undefined') {
  updatePricingButton();
  document.getElementById('pricing-modal-overlay').addEventListener('click', e => {
    if (e.target === document.getElementById('pricing-modal-overlay')) closePricingModal();
  });
}
