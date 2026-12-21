// ---- URL loader ----
function fetchUrl() {
  const url = document.getElementById('url-in').value.trim();
  if (!url) return;
  fetch(url)
    .then(r => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.text(); })
    .then(text => loadJson(text, { type: 'url', url }))
    .catch(err => alert('Failed to load: ' + err.message));
}

// ---- JSON ingestion ----
function loadJson(text, source) {
  try {
    const d = JSON.parse(text);
    if (!d.sessions) throw new Error('Missing "sessions" key');
    globalData = d;
    stopAutoRefresh();
    renderAll();
    // Before kickoffSync, not after: syncPrices flips _syncing synchronously on
    // entry, so a check placed after it would see a sync in flight on every load
    // and never fire. Firing here replaces the kickoff instead (the guard drops
    // it), so a load still runs exactly one sync.
    autoResyncUnpriced();
    kickoffSync();
    if (source && (source.type === 'url' || source.type === 'github' || source.type === 'api')) {
      startAutoRefresh(source);
    }
  } catch(e) {
    alert('Invalid JSON: ' + e.message);
  }
}
