// ---- Render ----
let activeSessId      = null;
let activeSessLogLen  = 0;
let activeSessLastAt  = '';
let activePricingJson = null;
let activeRangeSig    = '';

// Shared filter dropdown: a trigger button + a popover panel of selectable rows.
// Items: [{ value, label, color? }]. In single mode value is the active scalar
// (null = "All"); in multi mode it's the active Set and rows carry checkboxes.
function buildFilterDropdown({ containerEl, items, active, isMulti, triggerText, onChange }) {
  const wrapper = document.createElement('div');
  wrapper.className = 'filter-dropdown';

  const trigger = document.createElement('button');
  trigger.className = 'profile-btn filter-dropdown-trigger';
  trigger.type = 'button';
  trigger.setAttribute('aria-haspopup', 'true');
  trigger.setAttribute('aria-expanded', 'false');

  const panel = document.createElement('div');
  panel.className = 'filter-dropdown-panel';

  function isChecked(value) {
    if (isMulti) return value === 'All' ? active.size === 0 : active.has(value);
    return value === 'All' ? active == null : active === value;
  }

  function syncTrigger() {
    trigger.textContent = triggerText();
  }

  function buildPanel() {
    panel.innerHTML = '';
    const makeRow = (item) => {
      const row = document.createElement('label');
      row.className = 'filter-dropdown-row';

      const input = document.createElement('input');
      input.type = isMulti ? 'checkbox' : 'radio';
      if (!isMulti) input.name = 'filter-dropdown-' + containerEl.id;
      input.checked = isChecked(item.value);

      input.onchange = () => {
        onChange(item.value, input.checked);
        buildPanel();
        syncTrigger();
        renderAll();
      };

      row.appendChild(input);
      if (item.color) {
        const dot = document.createElement('span');
        dot.className = 'dot';
        dot.style.background = item.color;
        row.appendChild(dot);
      }
      const labelSpan = document.createElement('span');
      labelSpan.className = 'filter-dropdown-label';
      labelSpan.textContent = item.label;
      row.appendChild(labelSpan);
      panel.appendChild(row);
    };

    makeRow({ value: 'All', label: 'All' });
    items.forEach(makeRow);
  }

  trigger.onclick = () => {
    const isOpen = panel.classList.contains('open');
    panel.classList.toggle('open', !isOpen);
    trigger.classList.toggle('open', !isOpen);
    trigger.setAttribute('aria-expanded', String(!isOpen));
  };

  // Close on outside click (registered once on document, checks containment)
  if (!document.__filterDropdownListener) {
    document.__filterDropdownListener = (e) => {
      document.querySelectorAll('.filter-dropdown').forEach(w => {
        if (!w.contains(e.target)) {
          w.querySelector('.filter-dropdown-panel').classList.remove('open');
          const t = w.querySelector('.filter-dropdown-trigger');
          t.classList.remove('open');
          t.setAttribute('aria-expanded', 'false');
        }
      });
    };
    document.addEventListener('click', document.__filterDropdownListener);
  }

  // Escape closes the panel and returns focus to its trigger.
  if (!document.__filterDropdownKeyListener) {
    document.__filterDropdownKeyListener = (e) => {
      if (e.key !== 'Escape') return;
      document.querySelectorAll('.filter-dropdown-panel.open').forEach(p => {
        p.classList.remove('open');
        const t = p.closest('.filter-dropdown')?.querySelector('.filter-dropdown-trigger');
        if (t) { t.classList.remove('open'); t.setAttribute('aria-expanded', 'false'); t.focus(); }
      });
    };
    document.addEventListener('keydown', document.__filterDropdownKeyListener);
  }

  buildPanel();
  syncTrigger();
  wrapper.appendChild(trigger);
  wrapper.appendChild(panel);
  containerEl.innerHTML = '';
  containerEl.appendChild(wrapper);
}

function renderProfileBar() {
  const profiles = [...new Set(
    Object.values(globalData.sessions).map(s => s.profile).filter(Boolean)
  )].sort();

  const all = Object.values(globalData.sessions);
  const hasOther = all.some(s => !s.profile && s.log && s.log.some(e => !e.event || e.event === 'compact'));

  const bar = document.getElementById('profile-bar');
  if (!profiles.length && !hasOther) { bar.hidden = true; activeProfile = null; return; }
  if (activeProfile === '__other__' && !hasOther) activeProfile = null;

  bar.hidden = false;
  const items = profiles.map(p => ({ value: p, label: p }));
  if (hasOther) items.push({ value: '__other__', label: 'other' });

  buildFilterDropdown({
    containerEl: document.getElementById('profile-pills'),
    items,
    active: activeProfile,
    isMulti: false,
    triggerText: () => (activeProfile == null ? 'All ▾' : (activeProfile === '__other__' ? 'other' : activeProfile) + ' ▾'),
    onChange: (value) => { activeProfile = value === 'All' ? null : value; },
  });
}

function renderModelBar() {
  const modelSet = new Set();
  for (const s of Object.values(globalData.sessions)) {
    if (s.model) modelSet.add(s.model);
    for (const e of (s.log || [])) {
      if (!e.event && e.model) modelSet.add(e.model);
    }
  }
  const models = [...modelSet].sort();
  buildModelColors(models);

  const bar = document.getElementById('model-bar');
  if (!models.length) { bar.hidden = true; return; }
  bar.hidden = false;

  buildFilterDropdown({
    containerEl: document.getElementById('model-pills'),
    items: models.map(m => ({ value: m, label: m, color: modelColor(m) })),
    active: activeModels,
    isMulti: true,
    triggerText: () => {
      if (activeModels.size === 0) return 'All ▾';
      const names = [...activeModels];
      return names.length === 1 ? names[0] + ' ▾' : names.length + ' models ▾';
    },
    onChange: (value, checked) => {
      if (value === 'All') {
        activeModels.clear();
      } else {
        if (checked) activeModels.add(value);
        else activeModels.delete(value);
        if (activeModels.size === 0) activeModels.clear(); // fall back to All
      }
    },
  });
}

// Empty app copy distinguishes "nothing loaded" from "loaded, but empty file".
function updateEmptyApp() {
  const title = document.getElementById('empty-title');
  const desc = document.getElementById('empty-desc');
  if (!title || !desc) return;
  if (globalData && !Object.keys(globalData.sessions || {}).length) {
    title.textContent = 'No sessions found';
    desc.textContent = 'The file loaded, but it contains no sessions. Load another file or connect a source above.';
  } else {
    title.textContent = 'Open your usage data';
    desc.textContent = 'Load the JSON log produced by the status line hook, or connect a URL, GitHub repo, or database.';
  }
}

function clearAllFilters() {
  activeProfile = null;
  activeModels.clear();
  if (typeof setRange === 'function') {
    setRange(0);
  } else {
    renderAll();
  }
}

function renderAll() {
  const sessions = getFilteredSessions()
    .sort((a, b) => new Date(b.last_activity_at) - new Date(a.last_activity_at));

  const hasData = !!(globalData && Object.keys(globalData.sessions || {}).length);
  document.body.classList.toggle('has-data', hasData);
  updateEmptyApp();

  let statCount = 0, totalTok = 0, totalComp = 0, totalCR = 0, totalIn = 0;
  for (const s of sessions) {
    const log = dedupe(s.log || []);
    const exch = log.filter(e => !e.event && isInDateRange(e.at));
    const compacts = log.filter(e => e.event === 'compact' && isInDateRange(e.at)).length;
    if (exch.length > 0 || compacts > 0) statCount++;
    totalTok  += exch.reduce((x, e) => x + e.input_tokens + e.cache_read_tokens + e.cache_write_tokens + e.output_tokens, 0);
    totalComp += compacts;
    totalCR   += exch.reduce((x, e) => x + e.cache_read_tokens, 0);
    totalIn   += exch.reduce((x, e) => x + e.input_tokens + e.cache_read_tokens + e.cache_write_tokens, 0);
  }

  document.getElementById('s-count').textContent    = statCount;
  document.getElementById('s-tokens').textContent   = fmtN(totalTok);
  document.getElementById('s-cache').textContent    = totalIn > 0 ? Math.round(totalCR / totalIn * 100) + '%' : '—';
  document.getElementById('s-compacts').textContent = totalComp;

  const pricing = getPricing();
  const costStat = document.getElementById('s-cost-stat');
  const statBar  = document.getElementById('stat-bar');
  if (pricing) {
    let cost = 0, unpriced = 0;
    const defaultIsEmpty = pricing._default.input === 0 && pricing._default.cacheRead === 0 &&
                           pricing._default.cacheWrite === 0 && pricing._default.output === 0;
    for (const s of sessions) {
      const log = dedupe(s.log || []);
      for (const e of log) {
        if (e.event || !isInDateRange(e.at)) continue;
        const key = e.model || s.model || '';
        const hasPrice = findPrice(key, pricing) !== null;
        if (!hasPrice && defaultIsEmpty) {
          unpriced += (e.input_tokens || 0) + (e.cache_read_tokens || 0) +
                      (e.cache_write_tokens || 0) + (e.output_tokens || 0);
        } else {
          const mp = entryModelPrice(e, s.model, pricing, e.at);
          cost += (e.input_tokens       || 0) / 1e6 * mp.input;
          cost += (e.cache_read_tokens  || 0) / 1e6 * mp.cacheRead;
          cost += (e.cache_write_tokens || 0) / 1e6 * mp.cacheWrite;
          cost += (e.output_tokens      || 0) / 1e6 * mp.output;
        }
      }
    }
    let costText = fmtCost(cost);
    if (unpriced > 0) costText += ` <span class="cost-warning">${ICONS.warning}${fmtN(unpriced)} unpriced</span>`;
    document.getElementById('s-cost').innerHTML = costText;
    costStat.style.display = '';
    statBar.classList.add('has-cost');
  } else {
    costStat.style.display = 'none';
    statBar.classList.remove('has-cost');
  }

  // Snapshot of active state before DOM rebuild
  const prevId     = activeSessId;
  const prevLogLen = activeSessLogLen;
  const prevLastAt = activeSessLastAt;
  const prevRangeSig = activeRangeSig;
  activeRangeSig = String(activeRange) + '|' + currentDateFrom + '|' + currentDateTo;
  const detailEl   = document.getElementById('detail');
  const prevScroll = detailEl ? detailEl.scrollTop : 0;

  const list = document.getElementById('sessions');
  list.innerHTML = '';
  let activeItem = null;

  if (!sessions.length) {
    const empty = document.createElement('div');
    empty.className = 'list-empty';
    const msg = document.createElement('div');
    msg.textContent = 'No sessions match the current filters.';
    const showAll = document.createElement('button');
    showAll.type = 'button';
    showAll.className = 'btn btn-sm';
    showAll.textContent = 'Show all';
    showAll.onclick = clearAllFilters;
    empty.appendChild(msg);
    empty.appendChild(showAll);
    list.appendChild(empty);
    const detail = document.getElementById('detail');
    if (detail) detail.innerHTML = '<div class="empty-state">No session to display</div>';
  }

  sessions.forEach((sess, i) => {
    const st = sessStats(sess);
    const el = document.createElement('div');
    el.className = 'sess-item';
    el.tabIndex = 0;
    el.setAttribute('role', 'button');
    // The same test the detail header makes, for the same reason: a local file,
    // a URL or a GitHub repo carries the transcript itself, the Database source
    // carries only the flag. Here it decides an indicator and nothing else — the
    // text is still resolved on demand, when someone opens the session.
    const hasTranscript = Array.isArray(sess.transcript) || sess.has_transcript === true;
    // Everything read from the log is text, not markup: a session title or a
    // model name is whatever the transcript happened to contain, and both reach
    // the DOM through innerHTML. A title with a `"` in it would otherwise end
    // the `title` attribute and the rest of it would be parsed as markup. `esc`
    // is the shared escaper (daily-chart.js); it covers `&`, `<`, `>` and `"`,
    // which is every context used here — the attributes are double-quoted.
    el.innerHTML = `
      <div class="sess-head">
        <div class="sess-name" title="${esc(sess.session_name || sess.session_id)}">${esc(sess.session_name || sess.session_id.slice(0, 8))}</div>
        ${hasTranscript ? `<span class="sess-badge">${ICONS.transcript}<span class="sr-only">Has a transcript</span></span>` : ''}
      </div>
      <div class="sess-meta">${esc(sess.model)}</div>
      <div class="sess-meta">${fmtN(st.total)} &middot; ${fmtDt(sess.started_at)}</div>
    `;
    const select = () => {
      document.querySelectorAll('.sess-item').forEach(x => {
        x.classList.remove('active');
        x.removeAttribute('aria-current');
      });
      el.classList.add('active');
      el.setAttribute('aria-current', 'true');
      activeSessId = sess.session_id;
      renderDetail(sess);
      scrollDetailIntoView();
    };
    el.onclick = select;
    el.addEventListener('keydown', e => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); select(); }
    });
    list.appendChild(el);

    // Restore or default active item
    if (prevId ? sess.session_id === prevId : i === 0) {
      el.classList.add('active');
      el.setAttribute('aria-current', 'true');
      activeItem = { el, sess };
    }
  });

  // Fallback: first session if prev selection not found
  if (!activeItem && sessions.length) {
    const firstEl = list.querySelector('.sess-item');
    if (firstEl) {
      firstEl.classList.add('active');
      firstEl.setAttribute('aria-current', 'true');
      activeItem = { el: firstEl, sess: sessions[0] };
    }
  }

  if (activeItem) {
    const { sess } = activeItem;
    activeSessId = sess.session_id;

    // Only re-render detail if this session's data or pricing changed
    const currentPricingJson = JSON.stringify(getPricing());
    const dataChanged = !prevId ||
      sess.last_activity_at !== prevLastAt ||
      (sess.log || []).length !== prevLogLen ||
      activeRangeSig !== prevRangeSig ||
      currentPricingJson !== activePricingJson;
    activePricingJson = currentPricingJson;

    if (dataChanged) {
      renderDetail(sess);
    } else {
      if (detailEl) detailEl.scrollTop = prevScroll;
    }
  }

  renderProfileBar();
  renderModelBar();
  updateDateScope(sessions);
  initDailySection();
}

function renderDetail(sess) {
  // Track for change detection on next renderAll
  activeSessLogLen = (sess.log || []).length;
  activeSessLastAt = sess.last_activity_at || '';

  const st     = sessStats(sess);
  const detail = document.getElementById('detail');

  const pricing = getPricing();

  // Collect distinct models from log entries; fall back to sess.model for display
  const entryModels = [...new Set(
    (sess.log || []).filter(e => !e.event && e.model).map(e => e.model)
  )];
  const modelDisplay = entryModels.length > 0 ? entryModels.join(', ') : (sess.model || '—');

  // The viewer holds a snapshot of one session; don't leave it showing another.
  closeTranscriptForSession(sess.session_id);

  // A local file, a URL or a GitHub repo carries the transcript itself; the
  // Database source carries only the flag, and the text is fetched on demand.
  const hasTranscript = Array.isArray(sess.transcript) || sess.has_transcript === true;

  detail.innerHTML = `
    <div class="detail-header">
      <button class="btn btn-sm detail-back" type="button" onclick="backToSessions()" aria-label="Back to sessions">${ICONS.chevronLeft}Sessions</button>
      <div class="detail-head-row">
        <div>
          <h2>${esc(sess.session_name || sess.session_id)}</h2>
          <p>${esc(modelDisplay)} &middot; ${fmtDt(sess.started_at)} &middot; ${fmtDur(sess.started_at, sess.last_activity_at)} &middot; ${st.exch.length} exchanges</p>
        </div>
        ${hasTranscript ? `<button class="btn btn-sm detail-transcript" type="button" onclick="openTranscriptModal()">${ICONS.transcript}Transcript</button>` : ''}
      </div>
    </div>
    <div class="detail-stats">
      <div><div class="ds-label">Total tokens</div><div class="ds-val">${fmtN(st.total)}</div></div>
      <div><div class="ds-label">Cache hit rate</div><div class="ds-val">${Math.round(st.cacheHit)}%</div></div>
      <div><div class="ds-label">Compacts</div><div class="ds-val">${st.compacts}</div></div>
      <div><div class="ds-label">Last context</div><div class="ds-val">${esc(sess._state?.last_ctx ?? '—')}%</div></div>
    </div>
    <div class="chart-section">
      <h3>Tokens per Exchange</h3>
      <div class="legend">
        <span><span class="dot" style="background:${TC.input}"></span>Input</span>
        <span><span class="dot" style="background:${TC.cache_read}"></span>Cache read</span>
        <span><span class="dot" style="background:${TC.cache_write}"></span>Cache write</span>
        <span><span class="dot" style="background:${TC.output}"></span>Output</span>
        <span style="color:var(--orange)">&#10072; Compact</span>
      </div>
      <div class="chart-wrap"><canvas id="c-tok" role="img" aria-label="Tokens per exchange by token type"></canvas><div id="tok-tooltip" class="chart-tooltip"></div></div>
    </div>
    <div class="chart-section">
      <h3>Context Window Usage</h3>
      <div class="chart-wrap"><canvas id="c-ctx" role="img" aria-label="Context window usage per exchange"></canvas><div id="ctx-tooltip" class="chart-tooltip"></div></div>
    </div>
    <div class="log-section">
      <h3>Exchange Log</h3>
      ${buildLogTable(st.log, pricing, sess.model)}
    </div>
  `;

  buildCharts(st.log);
}

function scrollDetailIntoView() {
  if (!window.matchMedia(`(max-width: ${MOBILE_BREAKPOINT}px)`).matches) return;
  const detail = document.getElementById('detail');
  if (!detail) return;
  requestAnimationFrame(() => {
    detail.scrollIntoView({
      behavior: prefersReducedMotion() ? 'auto' : 'smooth',
      block: 'start'
    });
  });
}

function backToSessions() {
  const list = document.getElementById('sessions');
  if (!list) return;
  list.scrollIntoView({
    behavior: prefersReducedMotion() ? 'auto' : 'smooth',
    block: 'start'
  });
  const active = document.querySelector('.sess-item.active');
  if (active) active.focus({ preventScroll: true });
}
