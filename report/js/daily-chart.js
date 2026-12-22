function localDateStr(d) {
  const dt = typeof d === 'string' ? new Date(d) : d;
  return `${dt.getFullYear()}-${String(dt.getMonth()+1).padStart(2,'0')}-${String(dt.getDate()).padStart(2,'0')}`;
}

function esc(s) { return String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

function pctStr(part, total) {
  if (!total || part <= 0) return '0%';
  const pct = Math.round(part / total * 100);
  return pct === 0 ? '<1%' : pct + '%';
}

let dailyChart = null;
let _dailyModalTrigger = null;
let activeRange = 'month';
let currentDateFrom = '';
let currentDateTo = '';
let dailySectionInitialized = false;
let _dailyPieCharts = [];

function computeDailyByModel(range, fromDate, toDate, pricingData) {
  const tokens = {};
  const costs = {};
  const daySet = new Set();
  const hasPricing = !!pricingData;

  for (const sess of getFilteredSessions()) {
    const sessModel = sess.model || '';
    for (const e of dedupe(sess.log || [])) {
      if (e.event || !e.at) continue;
      const day = localDateStr(e.at);
      const model = e.model || sessModel || '(unknown)';
      daySet.add(day);
      const tok = (tokens[model] = tokens[model] || {});
      tok[day] = (tok[day] || 0) +
        (e.input_tokens || 0) + (e.cache_read_tokens || 0) +
        (e.cache_write_tokens || 0) + (e.output_tokens || 0);
      if (hasPricing) {
        const mp = entryModelPrice(e, sessModel, pricingData, e.at);
        const c = (costs[model] = costs[model] || {});
        c[day] = (c[day] || 0) +
          (e.input_tokens        || 0) / 1e6 * mp.input +
          (e.cache_read_tokens   || 0) / 1e6 * mp.cacheRead +
          (e.cache_write_tokens  || 0) / 1e6 * mp.cacheWrite +
          (e.output_tokens       || 0) / 1e6 * mp.output;
      }
    }
  }

  let days = [...daySet].sort();

  if (range === 'custom') {
    days = days.filter(d => d >= fromDate && d <= toDate);
  } else if (range === 'today') {
    const todayStr = localDateStr(new Date());
    days = days.filter(d => d === todayStr);
  } else if (range === 'month') {
    const today = new Date();
    const cutoffStr = `${today.getFullYear()}-${String(today.getMonth()+1).padStart(2,'0')}-01`;
    days = days.filter(d => d >= cutoffStr);
  } else if (range > 0) {
    const today = new Date();
    const cutoff = new Date(today.getFullYear(), today.getMonth(), today.getDate() - (range - 1));
    const cutoffStr = localDateStr(cutoff);
    days = days.filter(d => d >= cutoffStr);
  }

  const modelTotals = {};
  for (const m of Object.keys(tokens)) {
    modelTotals[m] = Object.values(tokens[m] || {}).reduce((s, v) => s + v, 0);
  }
  const models = Object.keys(tokens).sort((a, b) => {
    const ta = modelTotals[a] || 0;
    const tb = modelTotals[b] || 0;
    if (tb !== ta) return tb - ta;
    const ca = costs ? Object.values(costs[a] || {}).reduce((s, v) => s + v, 0) : 0;
    const cb = costs ? Object.values(costs[b] || {}).reduce((s, v) => s + v, 0) : 0;
    return cb - ca;
  });
  return { days, models, tokens, costs: hasPricing ? costs : null };
}

function makeDailyTooltipHandler(agg, dayTotals, dayCosts) {
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&', '<': '<', '>': '>', '"': '"' }[c]));
  return function(context) {
    const el = document.getElementById('daily-tooltip');
    if (!el) return;
    const tt = context.tooltip;
    if (!tt || tt.opacity === 0 || !tt.dataPoints || !tt.dataPoints.length) {
      el.style.display = 'none';
      return;
    }
    const i = tt.dataPoints[0].dataIndex;
    const day = agg.days[i];
    const active = agg.models.filter(m => (agg.tokens[m][day] || 0) > 0).length;
    const total = dayTotals[i];
    const costTotal = dayCosts ? dayCosts[i] : null;

    const rows = agg.models
      .filter(m => (agg.tokens[m][day] || 0) > 0)
      .map(m => ({
        m,
        tok: agg.tokens[m][day],
        cost: agg.costs ? (agg.costs[m][day] || 0) : undefined
      }))
      .sort((a, b) => (b.tok - a.tok) || ((b.cost || 0) - (a.cost || 0)));

    let html = '<div class="tt-title">' + esc(fmtDay(day)) + '</div>';
    html += '<div class="tt-total">Total: ' + fmtTokens(total) + ' · ' + active + ' model' + (active === 1 ? '' : 's');
    if (costTotal !== null) html += ' · ' + fmtCost(costTotal);
    html += '</div>';
    for (const r of rows) {
      const pctTokStr = pctStr(r.tok, total);
      let line = '<span class="tt-swatch" style="background:' + modelColor(r.m) + '"></span>' + esc(r.m) + ': ' + fmtTokens(r.tok);
      if (r.cost !== undefined) line += ' · ' + fmtCost(r.cost);
      if (costTotal !== null) {
        const pctCostStr = pctStr(r.cost || 0, costTotal);
        line += ' (' + pctTokStr + ' tok · ' + pctCostStr + ' cost)';
      } else {
        line += ' (' + pctTokStr + ' tok)';
      }
      html += '<div class="tt-row">' + line + '</div>';
    }
    el.innerHTML = html;
    el.style.display = 'block';
    placeChartTooltip(el, tt);
  };
}

function renderDailyChart(range, fromDate, toDate) {
  if (!globalData) return;

  const pricingData = getPricing();
  const agg = computeDailyByModel(range, fromDate, toDate, pricingData);
  const emptyEl = document.querySelector('.daily-empty');
  const canvasEl = document.getElementById('c-daily');

  if (dailyChart) { dailyChart.destroy(); dailyChart = null; }

  if (!agg.days.length) {
    emptyEl.style.display = 'flex';
    canvasEl.style.display = 'none';
    canvasEl.removeAttribute('aria-label');
    renderDailyLegend([]);
    return;
  }

  emptyEl.style.display = 'none';
  canvasEl.style.display = '';
  renderDailyLegend(agg.models);

  const dayTotals = agg.days.map(d =>
    agg.models.reduce((s, m) => s + (agg.tokens[m][d] || 0), 0)
  );
  const dayCosts = agg.costs ? agg.days.map(d =>
    agg.models.reduce((s, m) => s + (agg.costs[m][d] || 0), 0)
  ) : null;
  const chartTotal = dayTotals.reduce((a, b) => a + b, 0);
  canvasEl.setAttribute(
    'aria-label',
    'Daily token usage from ' + fmtDay(agg.days[0]) + ' to ' + fmtDay(agg.days[agg.days.length - 1]) +
    '. Total ' + fmtN(chartTotal) + ' tokens.'
  );
  canvasEl.setAttribute('aria-describedby', 'daily-legend');

  const gridColor = cssVar('--chart-grid');
  const tickColor = cssVar('--muted');
  const borderColor = cssVar('--chart-bar-border');
  dailyChart = new Chart(canvasEl, {
    type: 'bar',
    data: {
      labels: agg.days.map(d => fmtDay(d)),
      datasets: agg.models.map(m => ({
        label: m,
        data: agg.days.map(d => agg.tokens[m][d] || 0),
        backgroundColor: modelColor(m),
        borderColor: borderColor,
        borderWidth: 1,
        borderRadius: 2,
        borderSkipped: false,
        maxBarThickness: 40,
        stack: 's',
      }))
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: prefersReducedMotion() ? false : { duration: 180 },
      plugins: {
        legend: { display: false },
        tooltip: {
          mode: 'index',
          intersect: false,
          enabled: false,
          external: makeDailyTooltipHandler(agg, dayTotals, dayCosts),
        },
      },
      scales: {
        x: { stacked: true, ticks: { color: tickColor, font: { size: chartFontSize() }, maxTicksLimit: 20 }, grid: { color: gridColor } },
        y: { stacked: true, ticks: { color: tickColor, font: { size: chartFontSize() }, callback: v => fmtN(v) }, grid: { color: gridColor }, beginAtZero: true }
      }
    }
  });

  // Click na barra: abre modal com os gráficos pizza do dia
  canvasEl.tabIndex = 0;
  canvasEl.onclick = (e) => {
    const points = dailyChart.getElementsAtEventForMode(e, 'nearest', { intersect: true }, false);
    if (!points.length) return;
    canvasEl.focus();
    const dayIndex = points[0].index;
    const day = agg.days[dayIndex];
    openDailyModal(agg, day, dayTotals, dayCosts);
  };
  canvasEl.onkeydown = (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    const day = agg.days[agg.days.length - 1];
    openDailyModal(agg, day, dayTotals, dayCosts);
  };
}

function renderDailyLegend(models) {
  const legend = document.getElementById('daily-legend');
  if (!legend) return;
  legend.innerHTML = '';
  for (const model of models) {
    const item = document.createElement('span');
    item.className = 'chart-legend-item';
    const swatch = document.createElement('span');
    swatch.className = 'chart-legend-swatch';
    swatch.style.background = modelColor(model);
    const label = document.createElement('span');
    label.textContent = model;
    item.appendChild(swatch);
    item.appendChild(label);
    legend.appendChild(item);
  }
}

function openDailyModal(agg, day, dayTotals, dayCosts) {
  const total = dayTotals[agg.days.indexOf(day)];
  const costTotal = dayCosts ? dayCosts[agg.days.indexOf(day)] : 0;

  const activeModels = Object.keys(agg.tokens).filter(m => (agg.tokens[m][day] || 0) > 0);

  const tokModels = [...activeModels].sort((a, b) => (agg.tokens[b][day] || 0) - (agg.tokens[a][day] || 0));
  const costModels = [...activeModels]
    .filter(m => agg.costs && (agg.costs[m][day] || 0) > 0)
    .sort((a, b) => (agg.costs[b][day] || 0) - (agg.costs[a][day] || 0));

  const overlay = document.getElementById('daily-modal-overlay');
  _dailyModalTrigger = document.activeElement;
  const subtitle = document.getElementById('daily-modal-subtitle');
  subtitle.textContent = esc(fmtDay(day)) + ' · Total: ' + fmtTokens(total || 0) + (costTotal !== null ? ' · ' + fmtCost(costTotal) : '');

  buildLabels('daily-labels-tok', agg.tokens, day, tokModels, total, fmtTokens);
  buildLabels('daily-labels-cost', agg.costs, day, costModels, costTotal !== null ? costTotal : null, fmtCost);

  const pieBlockCost = document.getElementById('daily-pie-cost-block');
  pieBlockCost.style.display = costTotal !== null && costModels.length ? 'flex' : 'none';

  // Destrói gráficos anteriores
  _dailyPieCharts.forEach(ch => ch.destroy());
  _dailyPieCharts = [];
  document.querySelectorAll('.daily-modal-pie .chart-tooltip').forEach(t => t.remove());

  _dailyPieCharts.push(newDailyPie('daily-pie-tok', tokModels.map(m => agg.tokens[m][day] || 0), tokModels, fmtTokens));
  if (costModels.length) {
    _dailyPieCharts.push(newDailyPie('daily-pie-cost', costModels.map(m => agg.costs[m][day] || 0), costModels, fmtCost));
  }

  overlay.classList.add('open');
  requestAnimationFrame(() => {
    const target = overlay.querySelector('.modal-close') || overlay.querySelector('.modal');
    if (target) target.focus();
  });
}

function closeDailyModal() {
  const overlay = document.getElementById('daily-modal-overlay');
  if (!overlay) return;
  overlay.classList.remove('open');
  _dailyPieCharts.forEach(ch => ch.destroy());
  _dailyPieCharts = [];
  document.querySelectorAll('.daily-modal-pie .chart-tooltip').forEach(t => t.remove());
  if (_dailyModalTrigger && document.contains(_dailyModalTrigger)) _dailyModalTrigger.focus();
  _dailyModalTrigger = null;
}

function newDailyPie(id, values, models, fmtFn) {
  const canvas = document.getElementById(id);
  if (!canvas) return null;
  const total = values.reduce((a, b) => a + b, 0);
  canvas.setAttribute('role', 'img');
  canvas.setAttribute(
    'aria-label',
    models.length + ' models. Total ' + (fmtFn ? fmtFn(total) : String(total)) + '.'
  );

  // Create tooltip element appended to chart's parent container
  const tip = document.createElement('div');
  tip.className = 'chart-tooltip pie-tip';
  tip.style.display = 'none';
  canvas.parentElement.appendChild(tip);

  return new Chart(canvas.getContext('2d'), {
    type: 'pie',
    data: { labels: models.map(m => esc(m)), datasets: [{ data: values, backgroundColor: models.map(m => modelColor(m)) }] },
    options: {
      responsive: false,
      animation: prefersReducedMotion() ? false : { duration: 180 },
      plugins: {
        legend: { display: false },
        tooltip: {
          enabled: false,
          external: function(context) {
            const tt = context.tooltip;
            if (!tt || tt.opacity === 0 || !tt.dataPoints || !tt.dataPoints.length) {
              tip.style.display = 'none';
              return;
            }
            const i = tt.dataPoints[0].dataIndex;
            const label = context.chart.data.labels[i] || '';
            const value = context.chart.data.datasets[0].data[i] || 0;
            const pct = total > 0 ? Math.round(value / total * 100) : 0;
            const formatted = fmtFn ? fmtFn(value) : String(value);
            const color = context.chart.data.datasets[0].backgroundColor[i] || '';

            tip.innerHTML = '<span class="tt-swatch" style="background:' + color + '; margin-right: 5px;"></span>' + esc(label) + ': ' + formatted + ' (' + pct + '%)';
            tip.style.display = 'block';

            // Position tooltip relative to chart's parent container
            const wrap = canvas.parentElement;
            const rect = canvas.getBoundingClientRect();
            const wrapRect = wrap.getBoundingClientRect();
            let left = tt.caretX + (rect.left - wrapRect.left);
            let top = tt.caretY + (rect.top - wrapRect.top);
            const tipW = tip.offsetWidth;
            const tipH = tip.offsetHeight;
            if (left + tipW > wrap.clientWidth) left = left - tipW - 14;
            if (left < 0) left = 0;
            if (top < 0) top = tt.caretY + (rect.top - wrapRect.top) + 14;
            tip.style.left = left + 'px';
            tip.style.top = top + 'px';
          }
        }
      },
      cutout: '70%'
    }
  });
}

function buildLabels(id, map, day, models, total, fmtFn) {
  const el = document.getElementById(id);
  if (!el) return;
  el.innerHTML = models.map(m => {
    const v = map ? (map[m] && map[m][day] !== undefined ? map[m][day] : 0) : 0;
    const pct = pctStr(v, total);
    return '<div class="daily-pie-label"><span class="tt-swatch" style="background:' + modelColor(m) + '"></span>' + esc(m) + ': ' + fmtFn(v) + ' (' + pct + ')</div>';
  }).join('');
}

function updateDateScope(sessions) {
  const el = document.getElementById('date-scope');
  if (!el) return;
  if (!globalData) { el.textContent = ''; return; }

  const days = [];
  for (const s of sessions) {
    for (const e of (s.log || [])) {
      if (!e.event && e.at && isInDateRange(e.at)) days.push(localDateStr(e.at));
    }
  }
  if (!days.length) {
    el.textContent = 'No sessions in this period';
    return;
  }
  days.sort();
  const first = days[0];
  const last = days[days.length - 1];
  const span = first === last ? fmtDay(first) : fmtDay(first) + '–' + fmtDay(last);
  const count = sessions.length;
  el.textContent = 'Showing ' + span + ' · ' + count + (count === 1 ? ' session' : ' sessions');
}

function setRange(range) {
  activeRange = range;
  document.querySelectorAll('.range-btn').forEach(b => {
    const active = b.dataset.range === String(range);
    b.classList.toggle('active', active);
    b.setAttribute('aria-pressed', String(active));
  });
  const customDates = document.querySelector('.custom-dates');
  customDates.hidden = range !== 'custom';
  if (range === 'custom') {
    applyCustomRange();
    return;
  }
  currentDateFrom = '';
  currentDateTo = '';
  renderAll();
}

function applyCustomRange() {
  const from = document.getElementById('date-from').value;
  const to   = document.getElementById('date-to').value;
  if (from && to && from <= to) {
    currentDateFrom = from;
    currentDateTo   = to;
  }
  renderAll();
}

function initDailySection() {
  const section = document.getElementById('daily-section');
  section.hidden = false;

  if (dailySectionInitialized) {
    renderDailyChart(activeRange, currentDateFrom, currentDateTo);
    return;
  }

  dailySectionInitialized = true;

  document.querySelectorAll('#filter-bars .range-btn').forEach(btn => {
    btn.setAttribute('aria-pressed', String(btn.classList.contains('active')));
    btn.onclick = () => setRange(btn.dataset.range === '0' ? 0 : btn.dataset.range);
  });

  const today = new Date();
  const pad   = n => String(n).padStart(2, '0');
  const toISO = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const from30 = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 29);
  currentDateFrom = toISO(from30);
  currentDateTo   = toISO(today);
  document.getElementById('date-from').value = currentDateFrom;
  document.getElementById('date-to').value   = currentDateTo;

  document.getElementById('date-from').onchange = applyCustomRange;
  document.getElementById('date-to').onchange   = applyCustomRange;

  renderDailyChart(activeRange);
}