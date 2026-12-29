/* RF Jamming Analyzer — dashboard frontend */

let mode = 'sim';
let activePage = 'overview';
let simView = '2d';
let specView = '3d';
let pollTimer = null;
let streamTimer = null;
let streamPaused = false;
let tourTimer = null;
let tourIdx = 0;
let iterCount = 0;
let lastData = null;
let featureSpaceData = null;
let reportData = null;
const historyRows = [];

const plotMeta = {};
const hoverState = {};

const TOUR_ORDER = ['clean', 'barrage', 'partial_band', 'single_tone', 'multi_tone', 'sweep', 'pulsed', 'modulated'];
const CLASS_COLORS = {
  clean: '#3a4a9f', barrage: '#c42b2b', partial_band: '#c97a10', single_tone: '#18794e',
  multi_tone: '#8250b8', sweep: '#0e7c86', pulsed: '#c0397a', modulated: '#6b7794'
};

const FEATURE_GROUPS = [
  {
    title: 'Time-Domain Features (6)',
    items: [
      ['log_power_ratio', 'Normalized Power Ratio', 'Log10 ratio of frame power to clean reference'],
      ['excess_kurtosis', 'Excess Kurtosis', 'Measures impulsive / burst amplitude spikes'],
      ['envelope_cv', 'Envelope Variation (CV)', 'Std deviation divided by mean envelope |r|'],
      ['papr_db', 'Peak-to-Average Power (dB)', 'Max instantaneous power over average power'],
      ['active_duty_ratio', 'Active Burst Duty Ratio', 'Fraction of 32 blocks above 2.5x median'],
      ['block_peak_to_median_db', 'Block Burst Ratio (dB)', 'Loudest block power relative to median block']
    ]
  },
  {
    title: 'Frequency-Domain Features (6)',
    items: [
      ['sfm_global', 'Spectral Flatness (SFM)', '1.0 for white noise, near 0 for sharp tones'],
      ['spectral_entropy', 'Spectral Entropy', 'Normalized Shannon entropy across Welch PSD'],
      ['occupied_bw_ratio', 'Occupied Bandwidth Ratio', 'Fraction of PSD bins above 0.35x mean PSD'],
      ['subband_var_norm', 'Sub-Band Energy CV', 'Spread across 8 equal frequency sub-bands'],
      ['cfar_peak_count', 'CFAR Spectral Peaks', 'Number of isolated narrowband tone spikes'],
      ['peak_to_median_psd_db', 'Peak-to-Median PSD (dB)', 'Tallest spectral spike over median PSD floor']
    ]
  },
  {
    title: 'Time–Frequency STFT Features (3)',
    items: [
      ['sfm_stft_mean', 'Mean Per-Frame SFM', 'Low (<0.15) when each short frame is narrowband'],
      ['inst_freq_span', 'Instantaneous Freq Span', 'Frequency range covered by moving STFT peak'],
      ['sweep_consistency', 'Sweep Consistency', 'Fraction of steps drifting monotonically (chirp)']
    ]
  },
  {
    title: 'Higher-Order & Cyclic Features (3)',
    items: [
      ['cumulant_c40_mag', '4th-Order Cumulant |C40|', 'Near 0 for Gaussian noise, >0 for BPSK/QPSK'],
      ['cumulant_c42_mag', '4th-Order Cumulant |C42|', 'Separates modulated interferers from noise'],
      ['cyclic_peak_ratio', 'Cyclostationary Peak', 'Carrier / symbol-rate periodicity strength']
    ]
  }
];

function cssVar(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

function isDark() {
  return document.documentElement.getAttribute('data-theme') === 'dark';
}

function palette() {
  return {
    bg: cssVar('--surface'), grid: cssVar('--chart-grid'), axis: cssVar('--chart-axis'),
    text: cssVar('--ink'), muted: cssVar('--subtle'), blue: cssVar('--primary'),
    orange: cssVar('--warn'), red: cssVar('--bad'), green: cssVar('--good')
  };
}

function renderMathIn(el) {
  if (!el || typeof renderMathInElement !== 'function') return;
  renderMathInElement(el, {
    delimiters: [
      { left: '$$', right: '$$', display: true },
      { left: '$', right: '$', display: false }
    ],
    throwOnError: false
  });
}

function setLoading(busy) {
  const sp = document.getElementById('loadSpinner');
  const pill = document.getElementById('sysStatePill');
  sp.classList.toggle('active', busy);
  document.body.classList.toggle('is-loading', busy);
  if (busy) {
    pill.className = 'status-pill warning';
    pill.textContent = 'Processing…';
  } else {
    pill.className = 'status-pill ready';
    pill.textContent = 'System ready';
  }
}

/* ---------------- NAVIGATION & VIEW SWITCHES ---------------- */
function navigate(page, btn) {
  activePage = page;
  document.querySelectorAll('.page-view').forEach(p => p.classList.remove('active'));
  document.querySelectorAll('.nav-item').forEach(n => n.classList.remove('active'));
  document.getElementById('page-' + page).classList.add('active');
  const navBtn = btn || document.querySelector(`.nav-item[data-page="${page}"]`);
  if (navBtn) {
    navBtn.classList.add('active');
    document.getElementById('crumbPage').textContent = navBtn.querySelector('.nav-label').textContent;
  }
  document.getElementById('navDrawer').classList.remove('open');
  window.scrollTo(0, 0);

  if (page === 'features' && !featureSpaceData) loadFeatureSpace();
  if ((page === 'classification' || page === 'performance') && !reportData) loadReportData();
  if (page === 'hardware') refreshPorts();

  requestAnimationFrame(() => {
    renderActivePageVisuals();
    renderMathIn(document.getElementById('page-' + page));
  });
}

function navigateById(page) {
  navigate(page, null);
}

function toggleTheme() {
  const html = document.documentElement;
  const next = isDark() ? 'light' : 'dark';
  html.setAttribute('data-theme', next);
  document.getElementById('themeBtn').textContent = next === 'dark' ? 'Light mode' : 'Dark mode';
  savePref('theme', next);
  renderActivePageVisuals();
}

function setSimView(v) {
  simView = v;
  document.getElementById('sim2dBtn').classList.toggle('active', v === '2d');
  document.getElementById('sim3dBtn').classList.toggle('active', v === '3d');
  document.getElementById('sim2dArea').style.display = v === '2d' ? 'grid' : 'none';
  document.getElementById('sim3dArea').style.display = v === '3d' ? 'grid' : 'none';
  if (lastData && activePage === 'simulator') requestAnimationFrame(() => renderSimulatorPage(lastData));
}

function setSpecView(v) {
  specView = v;
  document.getElementById('spec3dBtn').classList.toggle('active', v === '3d');
  document.getElementById('spec2dBtn').classList.toggle('active', v === '2d');
  document.getElementById('spec3dArea').style.display = v === '3d' ? 'block' : 'none';
  document.getElementById('spec2dArea').style.display = v === '2d' ? 'block' : 'none';
  if (lastData && activePage === 'spectrum') requestAnimationFrame(() => renderSpectrumPage(lastData));
}

/* ---------------- SIMULATION CONTROLS ---------------- */
function applyPreset(host, jammer, snr, jsr, btn) {
  document.querySelectorAll('.chip').forEach(c => c.classList.remove('active'));
  if (btn) btn.classList.add('active');
  if (mode !== 'sim') switchToSimMode(false);
  document.getElementById('hostSel').value = host;
  document.getElementById('jammerSel').value = jammer;
  document.getElementById('snrRange').value = snr;
  document.getElementById('snrLbl').textContent = snr + ' dB';
  document.getElementById('jsrRange').value = jsr;
  document.getElementById('jsrLbl').textContent = jsr + ' dB';
  runIteration();
}

function startStream() {
  if (mode !== 'sim') switchToSimMode(false);
  stopTimers(false);
  streamPaused = false;
  document.getElementById('btnStart').classList.add('btn-active');
  document.getElementById('btnPause').disabled = false;
  document.getElementById('btnResume').disabled = true;
  runIteration();
  streamTimer = setInterval(() => {
    if (!streamPaused) runIteration();
  }, 1200);
}

function pauseStream() {
  if (!streamTimer) return;
  streamPaused = true;
  document.getElementById('btnPause').disabled = true;
  document.getElementById('btnResume').disabled = false;
}

function resumeStream() {
  if (!streamTimer) return;
  streamPaused = false;
  document.getElementById('btnPause').disabled = false;
  document.getElementById('btnResume').disabled = true;
  runIteration();
}

function resetSimulation() {
  stopTimers(true);
  iterCount = 0;
  document.getElementById('durSel').value = '2048';
  applyPreset('qpsk', 'clean', 15, 10, document.querySelector('#page-simulator .chip'));
}

function stopTimers(resetUi) {
  if (streamTimer) { clearInterval(streamTimer); streamTimer = null; }
  if (tourTimer) { clearInterval(tourTimer); tourTimer = null; }
  streamPaused = false;
  if (resetUi) {
    document.getElementById('btnStart').classList.remove('btn-active');
    document.getElementById('btnPause').disabled = true;
    document.getElementById('btnResume').disabled = true;
    const tb = document.getElementById('tourBtn');
    tb.classList.remove('btn-active');
    tb.textContent = 'Auto-cycle';
  }
}

function toggleTour() {
  const btn = document.getElementById('tourBtn');
  if (tourTimer) {
    clearInterval(tourTimer);
    tourTimer = null;
    btn.classList.remove('btn-active');
    btn.textContent = 'Auto-cycle';
  } else {
    stopTimers(true);
    if (mode !== 'sim') switchToSimMode(false);
    btn.classList.add('btn-active');
    btn.textContent = 'Stop cycle';
    const step = () => {
      const jam = TOUR_ORDER[tourIdx % TOUR_ORDER.length];
      tourIdx += 1;
      document.getElementById('jammerSel').value = jam;
      runIteration();
    };
    step();
    tourTimer = setInterval(step, 2600);
  }
}

function exportSnapshot() {
  if (!lastData) { toast('Nothing to export yet. Analyze a frame first.', 'warn'); return; }
  const blob = new Blob([JSON.stringify(lastData, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `rf_analysis_${lastData.analytical_prediction}_${iterCount}.json`;
  a.click();
  URL.revokeObjectURL(a.href);
  toast(`Exported ${a.download}`);
}

/* ---------------- HARDWARE INTERFACE (ESP32 HIL) ---------------- */
function updateSourceIndicators() {
  const srcPill = document.getElementById('srcPill');
  const hwPill = document.getElementById('hwConnPill');
  if (mode === 'esp32') {
    const port = document.getElementById('portSel').value || 'Serial';
    srcPill.className = 'status-pill hil';
    srcPill.textContent = `ESP32 HIL (${port})`;
    const live = lastData && lastData.mode === 'esp32';
    hwPill.className = 'status-pill ' + (live ? 'ready' : 'warning');
    hwPill.textContent = live ? `Connected (${lastData.port})` : 'Waiting for ESP32 frame';
  } else {
    srcPill.className = 'status-pill';
    srcPill.textContent = 'Simulated (1 MHz)';
    hwPill.className = 'status-pill';
    hwPill.textContent = 'Disconnected (Simulation Mode)';
  }
}

async function refreshPorts(announce = false) {
  try {
    const res = await fetch('/api/status');
    const data = await res.json();
    const sel = document.getElementById('portSel');
    sel.innerHTML = '';
    if (!data.serial_ports.length) {
      const o = document.createElement('option');
      o.value = ''; o.textContent = 'No COM ports detected';
      sel.appendChild(o);
    } else {
      data.serial_ports.forEach(p => {
        const o = document.createElement('option');
        o.value = p.device;
        o.textContent = `${p.device} — ${p.description}`;
        sel.appendChild(o);
      });
    }
    if (announce) toast(data.serial_ports.length ? `Found ${data.serial_ports.length} serial port(s)` : 'No COM ports detected', data.serial_ports.length ? 'good' : 'warn');
  } catch (_) {
    toast('Could not list serial ports. Is the server running?', 'bad');
  }
}

function captureEspOnce() {
  stopTimers(true);
  mode = 'esp32';
  updateSourceIndicators();
  runIteration();
}

function togglePoll() {
  const b = document.getElementById('pollBtn');
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
    b.textContent = 'Start Live Auto-Poll (1s)';
    b.classList.remove('btn-active');
  } else {
    stopTimers(true);
    mode = 'esp32';
    updateSourceIndicators();
    runIteration();
    pollTimer = setInterval(runIteration, 1000);
    b.textContent = 'Stop Live Auto-Poll';
    b.classList.add('btn-active');
  }
}

function switchToSimMode(runNow = true) {
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  const pb = document.getElementById('pollBtn');
  pb.textContent = 'Start Live Auto-Poll (1s)';
  pb.classList.remove('btn-active');
  mode = 'sim';
  updateSourceIndicators();
  if (runNow) runIteration();
}

/* ---------------- 2D CANVAS RENDERING ---------------- */
function prepCanvas(id) {
  const c = document.getElementById(id);
  if (!c) return null;
  const dpr = window.devicePixelRatio || 1;
  const w = Math.max(220, c.clientWidth);
  const h = Math.max(180, c.clientHeight);
  c.width = Math.round(w * dpr);
  c.height = Math.round(h * dpr);
  const ctx = c.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w, h, canvas: c };
}

function fmtTick(v) {
  if (Math.abs(v) >= 100) return v.toFixed(0);
  if (Math.abs(v) >= 10) return v.toFixed(1);
  return v.toFixed(2).replace(/\.00$/, '');
}

function drawPlotBox(ctx, w, h, box, xMin, xMax, yMin, yMax, xLabel, yLabel) {
  const pal = palette();
  ctx.fillStyle = pal.bg;
  ctx.fillRect(0, 0, w, h);

  ctx.strokeStyle = pal.grid;
  ctx.lineWidth = 1;
  ctx.font = '10px "Roboto Mono", Consolas, monospace';

  for (let i = 0; i <= 4; i++) {
    const y = box.y + (box.h * i) / 4;
    ctx.beginPath(); ctx.moveTo(box.x, y); ctx.lineTo(box.x + box.w, y); ctx.stroke();
    const yv = yMax - ((yMax - yMin) * i) / 4;
    ctx.fillStyle = pal.muted;
    ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
    ctx.fillText(fmtTick(yv), box.x - 6, y);
  }

  for (let j = 0; j <= 4; j++) {
    const x = box.x + (box.w * j) / 4;
    ctx.beginPath(); ctx.moveTo(x, box.y); ctx.lineTo(x, box.y + box.h); ctx.stroke();
    const xv = xMin + ((xMax - xMin) * j) / 4;
    ctx.fillStyle = pal.muted;
    ctx.textAlign = j === 0 ? 'left' : (j === 4 ? 'right' : 'center');
    ctx.textBaseline = 'top';
    ctx.fillText(fmtTick(xv), x, box.y + box.h + 5);
  }

  ctx.strokeStyle = pal.axis;
  ctx.strokeRect(box.x, box.y, box.w, box.h);

  ctx.fillStyle = pal.text;
  ctx.font = '500 11px sans-serif';
  ctx.textAlign = 'center'; ctx.textBaseline = 'bottom';
  ctx.fillText(xLabel, box.x + box.w / 2, h - 2);

  ctx.save();
  ctx.translate(12, box.y + box.h / 2);
  ctx.rotate(-Math.PI / 2);
  ctx.textAlign = 'center'; ctx.textBaseline = 'top';
  ctx.fillText(yLabel, 0, 0);
  ctx.restore();
}

function drawCrosshair(ctx, box, st) {
  if (!st || !st.active) return;
  const pal = palette();
  ctx.save();
  ctx.setLineDash([4, 4]);
  ctx.strokeStyle = pal.blue;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(st.px, box.y); ctx.lineTo(st.px, box.y + box.h);
  ctx.moveTo(box.x, st.py); ctx.lineTo(box.x + box.w, st.py);
  ctx.stroke();
  ctx.restore();
}

function drawTimeCanvas(canvasId, metaKey, d, showClean = true, showBlocks = false) {
  const p = prepCanvas(canvasId);
  if (!p || !d) return;
  const { ctx, w, h } = p;
  const pal = palette();
  const wf = d.waveform;
  const box = { x: 52, y: 12, w: w - 66, h: h - 44 };
  let allY = wf.env.slice();
  if (showClean && d.clean_baseline && d.clean_baseline.env) allY = allY.concat(d.clean_baseline.env);
  const yMin = 0, yMax = Math.max(...allY, 0.5) * 1.08;
  const xMin = wf.t_ms[0], xMax = wf.t_ms[wf.t_ms.length - 1];
  drawPlotBox(ctx, w, h, box, xMin, xMax, yMin, yMax, 'Time (ms)', 'Envelope |r[n]|');
  plotMeta[metaKey] = { box, xMin, xMax, yMin, yMax, wf, draw: () => drawTimeCanvas(canvasId, metaKey, d, showClean, showBlocks) };

  const spanY = Math.max(yMax - yMin, 1e-6);
  const toY = v => box.y + box.h - ((v - yMin) / spanY) * box.h;
  ctx.save(); ctx.beginPath(); ctx.rect(box.x, box.y, box.w, box.h); ctx.clip();

  if (showBlocks && d.diagnostics && d.diagnostics.block_powers) {
    const bp = d.diagnostics.block_powers;
    const maxBp = Math.max(...bp, d.diagnostics.block_threshold, 1e-6);
    const bw = box.w / bp.length;
    bp.forEach((val, idx) => {
      const bh = (val / maxBp) * box.h * 0.85;
      ctx.fillStyle = val > d.diagnostics.block_threshold ? 'rgba(196, 43, 43, 0.18)' : 'rgba(58, 74, 159, 0.08)';
      ctx.fillRect(box.x + idx * bw, box.y + box.h - bh, Math.max(1, bw - 1), bh);
    });
  }

  if (showClean && d.clean_baseline && d.clean_baseline.env) {
    ctx.strokeStyle = pal.blue; ctx.lineWidth = 1.4; ctx.beginPath();
    d.clean_baseline.env.forEach((v, idx) => {
      const x = box.x + (idx / Math.max(d.clean_baseline.env.length - 1, 1)) * box.w, y = toY(v);
      if (idx === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    });
    ctx.stroke();
  }

  const obsColor = d.detection.jammed ? pal.red : pal.blue;
  ctx.strokeStyle = obsColor; ctx.lineWidth = 1.9; ctx.beginPath();
  wf.env.forEach((v, idx) => {
    const x = box.x + (idx / Math.max(wf.env.length - 1, 1)) * box.w, y = toY(v);
    if (idx === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  });
  ctx.stroke();

  drawCrosshair(ctx, box, hoverState[metaKey]);
  ctx.restore();
}

function drawPsdCanvas(canvasId, metaKey, d, showClean = true) {
  const p = prepCanvas(canvasId);
  if (!p || !d) return;
  const { ctx, w, h } = p;
  const pal = palette();
  const psd = d.psd;
  const box = { x: 52, y: 12, w: w - 66, h: h - 44 };
  const xMin = psd.freq_khz[0], xMax = psd.freq_khz[psd.freq_khz.length - 1];
  let allP = psd.power_db.slice();
  if (showClean && d.clean_baseline && d.clean_baseline.psd_db) allP = allP.concat(d.clean_baseline.psd_db);
  const yMin = Math.min(...allP) - 2, yMax = Math.max(...allP) + 4;
  drawPlotBox(ctx, w, h, box, xMin, xMax, yMin, yMax, 'Frequency (kHz)', 'PSD (dB)');
  plotMeta[metaKey] = { box, xMin, xMax, yMin, yMax, psd, draw: () => drawPsdCanvas(canvasId, metaKey, d, showClean) };

  const spanX = Math.max(xMax - xMin, 1e-6), spanY = Math.max(yMax - yMin, 1e-6);
  const toX = f => box.x + ((f - xMin) / spanX) * box.w;
  const toY = v => box.y + box.h - ((v - yMin) / spanY) * box.h;
  ctx.save(); ctx.beginPath(); ctx.rect(box.x, box.y, box.w, box.h); ctx.clip();

  if (showClean && d.clean_baseline && d.clean_baseline.psd_db) {
    ctx.strokeStyle = pal.blue; ctx.lineWidth = 1.5; ctx.beginPath();
    psd.freq_khz.forEach((f, i) => {
      const x = toX(f), y = toY(d.clean_baseline.psd_db[i]);
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    });
    ctx.stroke();
  }

  const fy = toY(psd.floor_db);
  ctx.setLineDash([5, 4]); ctx.strokeStyle = pal.muted; ctx.lineWidth = 1.1;
  ctx.beginPath(); ctx.moveTo(box.x, fy); ctx.lineTo(box.x + box.w, fy); ctx.stroke(); ctx.setLineDash([]);

  ctx.strokeStyle = d.detection.jammed ? pal.red : pal.blue; ctx.lineWidth = 2.0; ctx.beginPath();
  psd.freq_khz.forEach((f, i) => {
    const x = toX(f), y = toY(psd.power_db[i]);
    if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  });
  ctx.stroke();

  psd.peak_freqs_khz.forEach((pf, i) => {
    ctx.fillStyle = pal.orange;
    ctx.beginPath(); ctx.arc(toX(pf), toY(psd.peak_powers_db[i]), 3.8, 0, 2 * Math.PI); ctx.fill();
  });

  drawCrosshair(ctx, box, hoverState[metaKey]);
  ctx.restore();
}

/* Same colour stops as the 3D surface, so both spectrum views read alike. */
const HEAT_STOPS = [[0, 236, 237, 248], [0.3, 58, 74, 159], [0.65, 201, 122, 16], [1, 196, 43, 43]];
function heatColor(t) {
  const i = Math.max(1, HEAT_STOPS.findIndex(s => s[0] >= t));
  const a = HEAT_STOPS[i - 1], b = HEAT_STOPS[i], k = (t - a[0]) / (b[0] - a[0]);
  return `rgb(${[1, 2, 3].map(j => Math.round(a[j] + (b[j] - a[j]) * k)).join(',')})`;
}

function drawStft2DCanvas(canvasId, metaKey, d) {
  const p = prepCanvas(canvasId);
  if (!p || !d) return;
  const { ctx, w, h } = p;
  const pal = palette();
  const spec = d.spectrogram;
  const box = { x: 52, y: 12, w: w - 66, h: h - 44 };
  const xMin = spec.t_ms[0], xMax = spec.t_ms[spec.t_ms.length - 1];
  const yMin = spec.freq_khz[0], yMax = spec.freq_khz[spec.freq_khz.length - 1];
  drawPlotBox(ctx, w, h, box, xMin, xMax, yMin, yMax, 'Time (ms)', 'Frequency (kHz)');
  const Z = spec.db, rows = Z.length, cols = Z[0].length;
  let zMin = Infinity, zMax = -Infinity;
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) { if (Z[r][c] < zMin) zMin = Z[r][c]; if (Z[r][c] > zMax) zMax = Z[r][c]; }
  plotMeta[metaKey] = { box, xMin, xMax, yMin, yMax, spec, draw: () => drawStft2DCanvas(canvasId, metaKey, d) };
  zMin = Math.max(zMin, zMax - 45); // hide deep nulls so the signal stands out
  const span = Math.max(zMax - zMin, 1.0), cw = box.w / cols, ch = box.h / rows;
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
    const t = Math.max(0, Math.min(1, (Z[rows - 1 - r][c] - zMin) / span));
    ctx.fillStyle = heatColor(t);
    ctx.fillRect(box.x + c * cw, box.y + r * ch, Math.ceil(cw), Math.ceil(ch));
  }
  ctx.strokeStyle = pal.axis; ctx.strokeRect(box.x, box.y, box.w, box.h);
  drawCrosshair(ctx, box, hoverState[metaKey]);
}

/* ---------------- 3D WEBGL PLOTLY VISUALIZATIONS ---------------- */
function set3DCamera(preset) {
  const el = document.getElementById('hero3dPlot');
  if (!el || typeof Plotly === 'undefined') return;
  const cams = {
    iso: { eye: { x: 1.55, y: -1.65, z: 1.15 }, up: { x: 0, y: 0, z: 1 } },
    top: { eye: { x: 0.0, y: -0.01, z: 2.35 }, up: { x: 0, y: 1, z: 0 } },
    freq: { eye: { x: 2.3, y: 0.0, z: 0.25 }, up: { x: 0, y: 0, z: 1 } },
    time: { eye: { x: 0.0, y: -2.3, z: 0.25 }, up: { x: 0, y: 0, z: 1 } }
  };
  Plotly.relayout(el, { 'scene.camera': cams[preset] || cams.iso });
}

function renderHero3D(d) {
  const el = document.getElementById('hero3dPlot');
  if (!d || !el || typeof Plotly === 'undefined') return;
  const pal = palette();
  const spec = d.spectrogram;
  const showClean = document.getElementById('spClean').checked && d.clean_baseline && d.clean_baseline.spec_db;
  const showFloor = document.getElementById('spFloor').checked;
  const showPeaks = document.getElementById('spPeaks').checked;
  const style = document.getElementById('spStyle').value;

  const traces = [];
  let zMin = Infinity, zMax = -Infinity;
  spec.db.forEach(row => row.forEach(v => { if (v < zMin) zMin = v; if (v > zMax) zMax = v; }));

  if (style === 'surface') {
    traces.push({
      type: 'surface', name: 'Observed RF Spectrum',
      x: spec.t_ms, y: spec.freq_khz, z: spec.db,
      colorscale: [[0, '#ecedf8'], [0.3, '#3a4a9f'], [0.65, '#c97a10'], [1.0, '#c42b2b']],
      colorbar: { title: { text: 'Power (dB)', font: { color: pal.muted, size: 10 } }, tickfont: { color: pal.muted, size: 9.5 }, len: 0.75, thickness: 12 },
      hovertemplate: 'Time: %{x:.2f} ms<br>Freq: %{y:.1f} kHz<br>Power: %{z:.1f} dB<extra></extra>'
    });
  } else {
    const nT = spec.t_ms.length, step = Math.max(1, Math.floor(nT / 22));
    for (let j = 0; j < nT; j += step) {
      const zArr = spec.db.map(row => row[j]);
      traces.push({
        type: 'scatter3d', mode: 'lines', showlegend: j === 0, name: 'Waterfall Slice',
        x: spec.freq_khz.map(() => spec.t_ms[j]), y: spec.freq_khz, z: zArr,
        line: { color: zArr, colorscale: 'Bluered', width: 3.5 }
      });
    }
  }

  if (showClean) {
    traces.push({
      type: 'surface', name: 'Clean Baseline',
      x: spec.t_ms, y: spec.freq_khz, z: d.clean_baseline.spec_db,
      showscale: false, opacity: 0.32, colorscale: [[0, '#3a4a9f'], [1, '#3a4a9f']]
    });
  }

  if (showFloor) {
    const fl = d.noise_floor_db;
    traces.push({
      type: 'surface', name: 'Noise Floor',
      x: [spec.t_ms[0], spec.t_ms[spec.t_ms.length - 1]],
      y: [spec.freq_khz[0], spec.freq_khz[spec.freq_khz.length - 1]],
      z: [[fl, fl], [fl, fl]],
      showscale: false, opacity: 0.18, colorscale: [[0, '#80868b'], [1, '#80868b']], hoverinfo: 'skip'
    });
  }

  if (showPeaks && d.psd.peak_freqs_khz.length) {
    const tMid = spec.t_ms[Math.floor(spec.t_ms.length / 2)];
    const px = [], py = [], pz = [], txt = [];
    d.psd.peak_freqs_khz.forEach(pf => {
      px.push(tMid, tMid, null); py.push(pf, pf, null);
      pz.push(zMin, zMax + 1.5, null); txt.push('', `${pf.toFixed(1)} kHz`, '');
    });
    traces.push({
      type: 'scatter3d', mode: 'lines+markers+text', name: 'CFAR Peaks',
      x: px, y: py, z: pz, text: txt, textposition: 'top center',
      textfont: { color: pal.orange, size: 10 },
      line: { color: pal.orange, width: 4 }, marker: { size: 4, color: pal.orange }
    });
  }

  Plotly.react(el, traces, {
    uirevision: 'hero3d-keep', paper_bgcolor: 'rgba(0,0,0,0)', plot_bgcolor: pal.bg,
    margin: { l: 0, r: 0, t: 6, b: 0 },
    legend: { orientation: 'h', x: 0.01, y: 0.99, font: { color: pal.muted, size: 10 }, bgcolor: 'rgba(0,0,0,0)' },
    scene: {
      bgcolor: pal.bg, aspectmode: 'manual', aspectratio: { x: 1.3, y: 1.3, z: 0.72 },
      xaxis: { title: 'Time (ms)', gridcolor: pal.grid, color: pal.muted },
      yaxis: { title: 'Frequency (kHz)', gridcolor: pal.grid, color: pal.muted },
      zaxis: { title: 'Power (dB)', gridcolor: pal.grid, color: pal.muted },
      camera: { eye: { x: 1.55, y: -1.65, z: 1.15 } }
    }
  }, { responsive: true, displaylogo: false });
}

function renderSimulator3D(d) {
  if (!d || typeof Plotly === 'undefined') return;
  const pal = palette();
  const iq = d.iq_scatter;
  const tArr = iq.t_ms || iq.re.map((_, i) => i * d.duration_ms / iq.re.length);

  Plotly.react('sim3dHelix', [{
    type: 'scatter3d', mode: 'lines+markers', name: 'Complex Signal r[n]',
    x: tArr, y: iq.re, z: iq.im,
    line: { color: d.detection.jammed ? pal.red : pal.blue, width: 3 },
    marker: { size: 2.5, color: d.detection.jammed ? pal.red : pal.blue }
  }], {
    uirevision: 'simhelix', paper_bgcolor: 'rgba(0,0,0,0)', margin: { l: 0, r: 0, t: 8, b: 0 },
    scene: {
      bgcolor: pal.bg, aspectmode: 'manual', aspectratio: { x: 1.8, y: 1, z: 1 },
      xaxis: { title: 'Time (ms)', gridcolor: pal.grid, color: pal.muted },
      yaxis: { title: 'In-Phase (I)', gridcolor: pal.grid, color: pal.muted },
      zaxis: { title: 'Quadrature (Q)', gridcolor: pal.grid, color: pal.muted }
    }
  }, { responsive: true, displaylogo: false });

  const f = d.psd.freq_khz, p = d.psd.power_db;
  const traces = [
    { type: 'scatter3d', mode: 'lines', name: 'Observed PSD', x: f, y: f.map(() => 1.0), z: p, line: { color: d.detection.jammed ? pal.red : pal.blue, width: 5 } }
  ];
  if (d.clean_baseline && d.clean_baseline.psd_db) {
    traces.push({ type: 'scatter3d', mode: 'lines', name: 'Clean Baseline', x: f, y: f.map(() => 0.0), z: d.clean_baseline.psd_db, line: { color: pal.blue, width: 4 } });
  }
  Plotly.react('sim3dPsd', traces, {
    uirevision: 'simpsd3d', paper_bgcolor: 'rgba(0,0,0,0)', margin: { l: 0, r: 0, t: 8, b: 0 },
    legend: { orientation: 'h', x: 0.01, y: 0.99, font: { color: pal.muted, size: 10 }, bgcolor: 'rgba(0,0,0,0)' },
    scene: {
      bgcolor: pal.bg, aspectmode: 'manual', aspectratio: { x: 1.6, y: 0.8, z: 0.9 },
      xaxis: { title: 'Frequency (kHz)', gridcolor: pal.grid, color: pal.muted },
      yaxis: { title: '0=Clean, 1=Obs', gridcolor: pal.grid, color: pal.muted, tickvals: [0, 1] },
      zaxis: { title: 'PSD (dB)', gridcolor: pal.grid, color: pal.muted }
    }
  }, { responsive: true, displaylogo: false });
}

/* ---------------- PAGE RENDERERS ---------------- */
function renderOverviewPage(d) {
  if (!d) return;
  const det = d.detection;
  const tier = d.status_tier || (det.jammed ? 'jammed' : 'clean');
  const detCard = document.getElementById('ovDetCard');
  detCard.className = 'metric-card kpi-primary ' + (tier === 'clean' ? 'green' : (tier === 'warning' ? 'orange' : 'red'));
  document.getElementById('ovDetVal').textContent = det.jammed ? 'Jamming detected' : 'Clean';
  document.getElementById('ovDetVal').className = 'metric-val ' + (tier === 'clean' ? 'txt-blue' : (tier === 'warning' ? 'txt-orange' : 'txt-red'));
  document.getElementById('ovDetSub').textContent = `${det.jammed ? 'H1' : 'H0'} · score ${det.composite_score.toFixed(2)}, threshold ${det.gamma_composite.toFixed(2)}`;

  document.getElementById('ovHostVal').textContent = d.mode === 'sim' ? d.host.toUpperCase() : 'ESP32 ADC';
  document.getElementById('ovHostSub').textContent = `${d.num_samples} samples · ${d.duration_ms} ms`;
  document.getElementById('ovBerVal').textContent = d.ber === null ? 'N/A' : `${(d.ber * 100).toFixed(2)}%`;
  document.getElementById('ovBerSub').textContent = d.ber === null ? 'Not available for live capture' : 'Simulated link';
  document.getElementById('ovConfVal').textContent = `${((d.ml_probabilities[d.ml_prediction] || 0) * 100).toFixed(1)}%`;
  document.getElementById('ovConfSub').textContent = document.getElementById('modelSel').selectedOptions[0].textContent;

  document.getElementById('ovJamVal').textContent = d.true_display || d.ml_display;
  document.getElementById('ovJamSub').textContent = d.mode === 'sim' ? 'Selected Signal' : 'Live RF Capture';

  document.getElementById('ovSnrVal').textContent = d.mode === 'sim' ? `${d.snr_db} / ${d.jsr_db} dB` : `${d.signal_power_db.toFixed(1)} dB`;
  document.getElementById('ovSnrSub').textContent = `Floor: ${d.noise_floor_db.toFixed(1)} dB`;

  document.getElementById('ovClsVal').textContent = d.ml_display;
  document.getElementById('ovClsSub').textContent = `Rule-based: ${d.analytical_display}`;

  document.getElementById('ovTimeVal').textContent = `${d.timings_ms.total_ms || 0} ms`;
  document.getElementById('ovTimeSub').textContent = `DSP ${d.timings_ms.dsp_ms || 0} · ML ${d.timings_ms.ml_ms || 0} ms`;

  drawStft2DCanvas('cOvStft', 'cOvStft', d);
  drawPsdCanvas('cOvPsd', 'cOvPsd', d, true);
  drawTimeCanvas('cOvTime', 'cOvTime', d, true, false);
}

function renderSimulatorPage(d) {
  if (!d) return;
  if (simView === '2d') {
    drawTimeCanvas('cSimTime', 'cSimTime', d, true, false);
    drawPsdCanvas('cSimPsd', 'cSimPsd', d, true);
  } else {
    renderSimulator3D(d);
  }
  const berTxt = d.ber === null ? 'N/A (HIL)' : `${(d.ber * 100).toFixed(2)}% BER`;
  document.getElementById('simBerBadge').textContent = `Host: ${d.mode === 'sim' ? d.host.toUpperCase() : 'ESP32'} · ${berTxt}`;
  const detTxt = d.detection.jammed ? 'Jamming was detected (H1)' : 'Channel remained clean (H0)';
  document.getElementById('simInterp').innerHTML =
    `<strong>${d.true_display || d.ml_display}:</strong> ${detTxt} with composite statistic <code>${d.detection.composite_score.toFixed(2)}</code>. ` +
    (d.ber !== null
      ? `On the <strong>${d.host.toUpperCase()}</strong> link at SNR = ${d.snr_db} dB and JSR = ${d.jsr_db} dB, measured Bit Error Rate is <strong>${(d.ber * 100).toFixed(2)}%</strong>.`
      : '');
}

function renderSpectrumPage(d) {
  if (!d) return;
  if (specView === '3d') {
    renderHero3D(d);
  } else {
    drawTimeCanvas('cSpTime', 'cSpTime', d, document.getElementById('spClean').checked, true);
    drawPsdCanvas('cSpPsd', 'cSpPsd', d, document.getElementById('spClean').checked);
    drawStft2DCanvas('cSpStft', 'cSpStft', d);
  }

  const det = d.detection, z = d.detector_z || { z_energy: 0, z_spectral: 0, z_burst: 0 };
  const thr = det.gamma_composite;
  document.getElementById('spThrChip').textContent = `Threshold γ = ${thr.toFixed(2)}`;
  const bars = [
    ['CFAR Energy (Z_E)', z.z_energy, `${det.energy_ratio.toFixed(2)}×`],
    ['Spectral GLRT (0.85·Z_spec)', z.z_spectral, `${det.spectral_peak_db.toFixed(1)} dB`],
    ['Block Burst (0.90·Z_burst)', z.z_burst, `${det.burst_ratio_db.toFixed(1)} dB`]
  ];
  document.getElementById('spDetBars').innerHTML = bars.map(([lbl, val, raw]) => {
    const pct = Math.min(100, Math.max(0, (val / Math.max(thr * 2, 6)) * 100));
    const cls = val > thr ? 'bad' : '';
    return `<div class="prob-row" style="grid-template-columns:170px 1fr 112px;">
      <span>${lbl}</span>
      <div class="bar-track"><div class="bar-fill ${cls}" style="width:${pct.toFixed(1)}%"></div></div>
      <span style="font-family:var(--mono); text-align:right;">${val.toFixed(2)} (${raw})</span>
    </div>`;
  }).join('') + `<div style="font-size:12px; color:var(--muted); margin-top:8px;">Jarque–Bera Normality: <strong>${det.jarque_bera.toFixed(1)}</strong> · Peak-to-Median PSD: <strong>${d.features.peak_to_median_psd_db.toFixed(1)} dB</strong></div>`;

  document.getElementById('spInterp').innerHTML =
    `<strong>Spectral Summary:</strong> Spectral Flatness = <code>${d.features.sfm_global.toFixed(3)}</code> (1.0 = flat noise, 0 = tones), Spectral Entropy = <code>${d.features.spectral_entropy.toFixed(3)}</code>, CFAR Peaks = <code>${d.features.cfar_peak_count.toFixed(0)}</code>, STFT Sweep Consistency = <code>${d.features.sweep_consistency.toFixed(2)}</code>.`;
}

/* ---------------- FEATURE EXTRACTION PAGE ---------------- */
async function loadFeatureSpace() {
  try {
    const res = await fetch('/api/feature-space');
    if (!res.ok) throw new Error(res.status);
    featureSpaceData = await res.json();
  } catch (_) {
    notify('Could not load the feature-space reference data.', 'bad');
    return;
  }
  if (activePage === 'features' && lastData) renderFeaturesPage(lastData);
}

function renderFeaturesPage(d) {
  if (!d) return;
  document.getElementById('featDomains').innerHTML = FEATURE_GROUPS.map(g => `
    <div class="feat-card">
      <h4>${g.title}</h4>
      ${g.items.map(([k, lbl, tip]) => `
        <div class="f-row" title="${tip}">
          <span>${lbl}</span>
          <span class="f-val">${d.features[k]}</span>
        </div>`).join('')}
    </div>
  `).join('');

  if (typeof Plotly !== 'undefined' && d.live_projection && d.live_projection.radar_norm) {
    const pal = palette();
    const labels = d.feature_order.map(f => f.replace(/_/g, ' '));
    const rLive = d.live_projection.radar_norm;
    const traces = [{
      type: 'scatterpolar', r: [...rLive, rLive[0]], theta: [...labels, labels[0]],
      fill: 'toself', name: `Live (${d.ml_display})`,
      line: { color: d.detection.jammed ? pal.red : pal.blue, width: 2.2 },
      fillcolor: d.detection.jammed ? 'rgba(196, 43, 43, 0.16)' : 'rgba(58, 74, 159, 0.16)'
    }];
    if (featureSpaceData && featureSpaceData.h0_radar_norm) {
      const rH0 = featureSpaceData.h0_radar_norm;
      traces.push({
        type: 'scatterpolar', r: [...rH0, rH0[0]], theta: [...labels, labels[0]],
        fill: 'toself', name: 'Clean H0',
        line: { color: pal.blue, width: 1.8, dash: 'dot' }, fillcolor: 'rgba(58, 74, 159, 0.08)'
      });
    }
    Plotly.react('radarPlot', traces, {
      paper_bgcolor: 'rgba(0,0,0,0)', margin: { l: 72, r: 72, t: 24, b: 48 },
      legend: { orientation: 'h', x: 0, y: -0.12, font: { color: pal.muted, size: 10.5 } },
      polar: {
        bgcolor: pal.bg,
        radialaxis: { visible: true, range: [0, 1], gridcolor: pal.grid, tickfont: { color: pal.muted, size: 9 } },
        angularaxis: { gridcolor: pal.grid, tickfont: { color: pal.muted, size: 9.5 } }
      }
    }, { responsive: true, displaylogo: false });

    renderFeatureSpace3D(d);

    if (featureSpaceData) {
      const fs = featureSpaceData;
      const yLabels = fs.class_names.map(c => fs.class_display_names[c]);
      const zMat = fs.class_centroids_z.map(r => r.map(v => Math.max(-3, Math.min(3, v))));
      if (d.live_projection.z_scores) {
        yLabels.push('LIVE FRAME');
        zMat.push(d.live_projection.z_scores.map(v => Math.max(-3, Math.min(3, v))));
      }
      Plotly.react('featHeatmapPlot', [{
        type: 'heatmap', x: fs.feature_names, y: yLabels, z: zMat, zmin: -3, zmax: 3,
        colorscale: 'RdBu', reversescale: true,
        colorbar: { title: { text: 'Z', font: { color: pal.muted, size: 10 } }, tickfont: { color: pal.muted, size: 9 }, thickness: 12 }
      }], {
        paper_bgcolor: 'rgba(0,0,0,0)', plot_bgcolor: pal.bg, margin: { l: 130, r: 16, t: 10, b: 92 },
        xaxis: { tickangle: -38, tickfont: { color: pal.muted, size: 9.5 } },
        yaxis: { tickfont: { color: pal.muted, size: 10 } }
      }, { responsive: true, displaylogo: false });
    }
  }

  // Cyclostationary FFT 2D plot
  if (d.diagnostics && d.diagnostics.cyclic) {
    const cy = d.diagnostics.cyclic, cc = prepCanvas('cCyclic');
    if (cc) {
      const pal = palette();
      const box = { x: 52, y: 12, w: cc.w - 66, h: cc.h - 44 };
      const xMin = cy.alpha_khz[0], xMax = cy.alpha_khz[cy.alpha_khz.length - 1];
      const yMax = Math.max(...cy.sq_norm, ...cy.env_norm, 5) * 1.08;
      drawPlotBox(cc.ctx, cc.w, cc.h, box, xMin, xMax, 0, yMax, 'Cyclic Frequency α (kHz)', 'Norm. Mag / Median');
      plotMeta.cCyclic = { box, xMin, xMax, yMin: 0, yMax, cy, draw: () => renderFeaturesPage(d) };
      const drawLine = (arr, col) => {
        cc.ctx.strokeStyle = col; cc.ctx.lineWidth = 1.6; cc.ctx.beginPath();
        arr.forEach((v, i) => {
          const x = box.x + (i / Math.max(arr.length - 1, 1)) * box.w, y = box.y + box.h - (v / yMax) * box.h;
          if (i === 0) cc.ctx.moveTo(x, y); else cc.ctx.lineTo(x, y);
        });
        cc.ctx.stroke();
      };
      drawLine(cy.env_norm, pal.blue);
      drawLine(cy.sq_norm, pal.orange);
      drawCrosshair(cc.ctx, box, hoverState.cCyclic);
      document.getElementById('cycTag').textContent = `Cyclic Ratio: ${d.features.cyclic_peak_ratio.toFixed(2)}`;
      document.getElementById('hosSummary').textContent =
        `|C40| = ${d.features.cumulant_c40_mag.toFixed(3)}, |C42| = ${d.features.cumulant_c42_mag.toFixed(3)} — near 0 for Gaussian noise and elevated for BPSK/QPSK modulated interference.`;
    }
  }
}

function renderFeatureSpace3D(d) {
  const el = document.getElementById('feature3dPlot');
  if (!el || typeof Plotly === 'undefined' || !featureSpaceData) return;
  const pal = palette(), fs = featureSpaceData, modeVal = document.getElementById('fsModeSel').value;
  let axTitles = [], getXYZ = null, liveXYZ = null;
  if (modeVal === 'pca') {
    const vr = fs.pca_variance_ratio;
    axTitles = [`PC1 (${(vr[0]*100).toFixed(1)}%)`, `PC2 (${(vr[1]*100).toFixed(1)}%)`, `PC3 (${(vr[2]*100).toFixed(1)}%)`];
    getXYZ = (i) => fs.pca_points[i];
    liveXYZ = d && d.live_projection && d.live_projection.pca_xyz ? d.live_projection.pca_xyz : null;
  } else if (modeVal === 'physics') {
    const i1 = fs.feature_names.indexOf('sfm_global'), i2 = fs.feature_names.indexOf('active_duty_ratio'), i3 = fs.feature_names.indexOf('sweep_consistency');
    axTitles = ['Spectral Flatness', 'Active Duty Ratio', 'Sweep Consistency'];
    getXYZ = (i) => [fs.raw_features[i][i1], fs.raw_features[i][i2], fs.raw_features[i][i3]];
    liveXYZ = d ? [d.features.sfm_global, d.features.active_duty_ratio, d.features.sweep_consistency] : null;
  } else {
    const i1 = fs.feature_names.indexOf('cumulant_c42_mag'), i2 = fs.feature_names.indexOf('sfm_global'), i3 = fs.feature_names.indexOf('excess_kurtosis');
    axTitles = ['Cumulant |C42|', 'Spectral Flatness', 'Excess Kurtosis'];
    getXYZ = (i) => [fs.raw_features[i][i1], fs.raw_features[i][i2], fs.raw_features[i][i3]];
    liveXYZ = d ? [d.features.cumulant_c42_mag, d.features.sfm_global, d.features.excess_kurtosis] : null;
  }
  const traces = fs.class_names.map(cn => {
    const xs = [], ys = [], zs = [];
    fs.labels.forEach((lbl, idx) => { if (lbl === cn) { const pt = getXYZ(idx); xs.push(pt[0]); ys.push(pt[1]); zs.push(pt[2]); } });
    return { type: 'scatter3d', mode: 'markers', name: fs.class_display_names[cn], x: xs, y: ys, z: zs, marker: { size: 3.6, opacity: 0.72, color: CLASS_COLORS[cn] || '#80868b' } };
  });
  if (liveXYZ) {
    traces.push({
      type: 'scatter3d', mode: 'markers+text', name: 'LIVE FRAME',
      x: [liveXYZ[0]], y: [liveXYZ[1]], z: [liveXYZ[2]], text: ['LIVE'], textposition: 'top center',
      textfont: { color: pal.text, size: 11 }, marker: { size: 8.5, symbol: 'diamond', color: pal.red, line: { color: '#ffffff', width: 2 } }
    });
  }
  Plotly.react(el, traces, {
    uirevision: 'fspace-' + modeVal, paper_bgcolor: 'rgba(0,0,0,0)', margin: { l: 0, r: 0, t: 6, b: 0 },
    legend: { x: 0, y: 0.99, font: { color: pal.muted, size: 9.5 }, bgcolor: 'rgba(0,0,0,0)' },
    scene: {
      bgcolor: pal.bg,
      xaxis: { title: axTitles[0], gridcolor: pal.grid, color: pal.muted },
      yaxis: { title: axTitles[1], gridcolor: pal.grid, color: pal.muted },
      zaxis: { title: axTitles[2], gridcolor: pal.grid, color: pal.muted }
    }
  }, { responsive: true, displaylogo: false });
}

/* ---------------- CLASSIFICATION PAGE ---------------- */
function renderClassificationPage(d) {
  if (!d) return;
  const det = d.detection, f = d.features;
  const anaMatch = d.true_class ? d.analytical_prediction === d.true_class : true;
  const mlMatch = d.true_class ? d.ml_prediction === d.true_class : true;

  document.getElementById('clsKpis').innerHTML = `
    <div class="metric-card ${det.jammed ? 'red' : 'blue'}"><div class="metric-lbl">Stage 1 Gate</div><div class="metric-val">${det.jammed ? 'Jammed (H1)' : 'Clean (H0)'}</div><div class="metric-sub">Score ${det.composite_score.toFixed(2)} vs ${det.gamma_composite.toFixed(2)}</div></div>
    <div class="metric-card ${anaMatch ? 'green' : 'red'}"><div class="metric-lbl">Analytical Decision Tree</div><div class="metric-val">${d.analytical_display}</div><div class="metric-sub">Latency: ${d.timings_ms.analytical_ms || 0} ms</div></div>
    <div class="metric-card ${mlMatch ? 'green' : 'red'}"><div class="metric-lbl">Selected ML (${document.getElementById('modelSel').value.toUpperCase()})</div><div class="metric-val">${d.ml_display}</div><div class="metric-sub">Confidence: ${((d.ml_probabilities[d.ml_prediction] || 0) * 100).toFixed(1)}%</div></div>
    <div class="metric-card"><div class="metric-lbl">Classification Latency</div><div class="metric-val">${d.timings_ms.ml_ms || 0} ms</div><div class="metric-sub">Total pipeline: ${d.timings_ms.total_ms || 0} ms</div></div>
  `;

  const pred = d.analytical_prediction;
  const order = ['clean', 'pulsed', 'sweep', 'multi_tone', 'single_tone', 'barrage', 'modulated', 'partial_band'];
  const hitIdx = order.indexOf(pred);
  const nodes = [
    { id: 'clean', title: 'Gate 1: Clean vs. Jammed (H0 / H1)', cond: `Composite score ${det.composite_score.toFixed(2)} ${det.jammed ? '>' : '<='} ${det.gamma_composite.toFixed(2)}` },
    { id: 'pulsed', title: 'Rule 2: Temporal Burstiness (Pulsed)', cond: `Burst ratio ${f.block_peak_to_median_db.toFixed(1)} dB > 6.5 & kurtosis ${f.excess_kurtosis.toFixed(2)}` },
    { id: 'sweep', title: 'Rule 3: STFT Chirp Tracking (Sweep)', cond: `STFT flatness ${f.sfm_stft_mean.toFixed(2)} < 0.15 & consistency ${f.sweep_consistency.toFixed(2)} >= 0.65` },
    { id: 'multi_tone', title: 'Rule 4a: Discrete Comb Peaks (Multi-Tone)', cond: `CFAR peaks ${f.cfar_peak_count.toFixed(0)} >= 2 & OBW ${f.occupied_bw_ratio.toFixed(2)} < 0.13` },
    { id: 'single_tone', title: 'Rule 4b: Stationary Tone (Single-Tone)', cond: `CFAR peaks ${f.cfar_peak_count.toFixed(0)} = 1 & OBW ${f.occupied_bw_ratio.toFixed(2)} < 0.14` },
    { id: 'barrage', title: 'Rule 5: Wideband Flatness (Barrage)', cond: `SFM ${f.sfm_global.toFixed(2)} > 0.50 & sub-band CV ${f.subband_var_norm.toFixed(2)} < 0.40` },
    { id: 'modulated', title: 'Rule 6a: HOS & Cyclic (Modulated)', cond: `|C42| = ${f.cumulant_c42_mag.toFixed(2)} > 0.28 or cyclic = ${f.cyclic_peak_ratio.toFixed(2)} > 1.45` },
    { id: 'partial_band', title: 'Rule 6b: Gaussian Sub-Band (Partial-Band)', cond: `Sub-band CV ${f.subband_var_norm.toFixed(2)} >= 0.30 or OBW <= 0.65` }
  ];

  document.getElementById('interactiveTree').innerHTML = nodes.map((nd, idx) => {
    const isHit = nd.id === pred, isPass = hitIdx > idx;
    const cls = isHit ? 'matched' : (isPass ? 'passed' : 'skipped');
    const st = isHit ? '<span class="badge matched">SELECTED</span>' : (isPass ? '<span class="badge passed">PASSED</span>' : '<span class="badge">SKIPPED</span>');
    return `<div class="tree-step ${cls}">
      <div><div style="font-size:12.5px; font-weight:600;">${nd.title}</div><div style="font-size:11.5px; color:var(--muted);">${nd.cond}</div></div>
      ${st}
      <button class="btn btn-sm" onclick="applyPreset(document.getElementById('hostSel').value,'${nd.id}',15,10,null)">Test Class</button>
    </div>`;
  }).join('');

  document.getElementById('clsTraceBox').innerHTML = d.trace.map(t => `<div class="trace-item">${t}</div>`).join('');

  document.getElementById('clsTimeBadge').textContent = `${d.timings_ms.ml_ms || 0} ms`;
  document.getElementById('probList').innerHTML = d.class_names.map(cn => {
    const p = (d.ml_probabilities[cn] || 0) * 100, isTop = cn === d.ml_prediction;
    return `<div class="prob-row">
      <span>${d.class_display_names[cn]}</span>
      <div class="bar-track"><div class="bar-fill ${isTop ? 'hit' : ''}" style="width:${p.toFixed(1)}%"></div></div>
      <span style="font-family:var(--mono); text-align:right;">${p.toFixed(1)}%</span>
    </div>`;
  }).join('');

  const contribs = (d.feature_contributions || []).slice(0, 6);
  document.getElementById('contribMethod').textContent = contribs.length ? contribs[0].method : '';
  document.getElementById('contribBars').innerHTML = contribs.map(c => `
    <div class="prob-row" style="grid-template-columns:152px 1fr 54px;">
      <span><code>${c.feature}</code></span>
      <div class="bar-track"><div class="bar-fill ${c.score >= 0 ? 'hit' : 'warn'}" style="width:${(c.norm_importance * 100).toFixed(1)}%"></div></div>
      <span style="font-family:var(--mono); text-align:right;">${c.score >= 0 ? '+' : ''}${c.score.toFixed(2)}</span>
    </div>
  `).join('');

  const mRows = [
    { name: 'Analytical Tree', pred: d.analytical_prediction, disp: d.analytical_display, conf: 'Rule', t: (d.timings_ms.analytical_ms || 0) + ' ms' },
    ...['lda', 'gnb', 'svm', 'rf'].filter(k => d.all_models && d.all_models[k]).map(k => ({
      name: k.toUpperCase(), pred: d.all_models[k].prediction, disp: d.all_models[k].display,
      conf: (d.all_models[k].confidence * 100).toFixed(1) + '%', t: d.all_models[k].time_ms + ' ms'
    }))
  ];
  document.getElementById('clsCompareTable').innerHTML =
    '<table class="data-table"><thead><tr><th>Classifier</th><th>Prediction</th><th class="num">Confidence</th><th class="num">Time</th></tr></thead><tbody>' +
    mRows.map(r => {
      const ok = d.true_class ? r.pred === d.true_class : true;
      return `<tr><td><strong>${r.name}</strong></td><td class="${ok ? 'txt-green' : 'txt-red'}">${r.disp}</td><td class="num">${r.conf}</td><td class="num">${r.t}</td></tr>`;
    }).join('') + '</tbody></table>';

  if (reportData) renderModelMetrics();
}

/* ---------------- REPORT, CONFUSION MATRIX & PERFORMANCE ---------------- */
async function loadReportData() {
  try {
    const res = await fetch('/api/report-data');
    if (!res.ok) throw new Error(res.status);
    reportData = await res.json();
  } catch (_) {
    document.getElementById('figGrid').innerHTML = '<div class="empty-state">Could not load benchmark results. Reload the page to try again.</div>';
    notify('Could not load benchmark results.', 'bad');
    return;
  }
  if (activePage === 'classification') renderModelMetrics();
  if (activePage === 'performance') renderPerformancePage();
}

function renderModelMetrics() {
  if (!reportData || !reportData.confusion_matrices) return;
  const mKey = document.getElementById('cmModelSel').value;
  const cm = reportData.confusion_matrices[mKey];
  const mm = reportData.model_metrics ? reportData.model_metrics[mKey] : null;
  const el = document.getElementById('cmPlot');
  if (!cm || !el || typeof Plotly === 'undefined') return;
  const pal = palette();
  const labels = ['Clean', 'Barrage', 'Partial-B', '1-Tone', 'M-Tone', 'Sweep', 'Pulsed', 'Modulated'];
  Plotly.react(el, [{
    type: 'heatmap', x: labels, y: labels, z: cm, colorscale: 'Blues',
    text: cm.map(r => r.map(v => String(v))), texttemplate: '%{text}', showscale: true,
    colorbar: { tickfont: { color: pal.muted, size: 10 }, thickness: 12 }
  }], {
    paper_bgcolor: 'rgba(0,0,0,0)', plot_bgcolor: pal.bg, margin: { l: 78, r: 15, t: 12, b: 65 },
    xaxis: { title: 'Predicted Class', tickangle: -25, tickfont: { color: pal.muted, size: 10 }, titlefont: { color: pal.muted, size: 11 } },
    yaxis: { title: 'True Class', autorange: 'reversed', tickfont: { color: pal.muted, size: 10 }, titlefont: { color: pal.muted, size: 11 } }
  }, { responsive: true, displaylogo: false });

  if (mm) {
    document.getElementById('cmAccTag').textContent = `Accuracy: ${(mm.accuracy * 100).toFixed(2)}%`;
    document.getElementById('prfTable').innerHTML =
      '<thead><tr><th>Class</th><th class="num">Precision</th><th class="num">Recall</th><th class="num">F1-Score</th><th class="num">Support</th></tr></thead><tbody>' +
      mm.per_class.map(r => `<tr><td><strong>${r.display}</strong></td><td class="num">${(r.precision*100).toFixed(1)}%</td><td class="num">${(r.recall*100).toFixed(1)}%</td><td class="num">${(r.f1*100).toFixed(1)}%</td><td class="num">${r.support}</td></tr>`).join('') + '</tbody>';
  }
}

function renderPerformancePage() {
  const d = reportData;
  if (!d) return;
  const acc = d.accuracies || {}, roc = d.roc_auc || {};
  document.getElementById('benchKpis').innerHTML = `
    <div class="metric-card"><div class="metric-lbl">Analytical Tree</div><div class="metric-val">${((acc.analytical||0)*100).toFixed(2)}%</div><div class="metric-sub">White-box rules (JSR 0–20 dB)</div></div>
    <div class="metric-card"><div class="metric-lbl">LDA / Gaussian NB</div><div class="metric-val">${((acc.lda||0)*100).toFixed(2)}% / ${((acc.gnb||0)*100).toFixed(2)}%</div><div class="metric-sub">Classical statistical models</div></div>
    <div class="metric-card green"><div class="metric-lbl">RBF-SVM / Random Forest</div><div class="metric-val txt-green">${((acc.svm||0)*100).toFixed(2)}% / ${((acc.rf||0)*100).toFixed(2)}%</div><div class="metric-sub">Peak 8-class accuracy</div></div>
    <div class="metric-card blue"><div class="metric-lbl">Low-JSR Detection AUC</div><div class="metric-val">${(roc.composite||0).toFixed(4)}</div><div class="metric-sub">Composite vs Energy ${(roc.energy||0).toFixed(4)}</div></div>
  `;

  const abl = d.ablation || {};
  document.getElementById('ablationTable').innerHTML =
    '<thead><tr><th>Feature Domain Subset</th><th class="num">LDA</th><th class="num">GNB</th><th class="num">RBF-SVM</th><th class="num">RF</th></tr></thead><tbody>' +
    Object.entries(abl).map(([dom, s]) => `<tr><td>${dom}</td><td class="num">${(s.lda*100).toFixed(1)}%</td><td class="num">${(s.gnb*100).toFixed(1)}%</td><td class="num">${(s.svm*100).toFixed(1)}%</td><td class="num">${(s.rf*100).toFixed(1)}%</td></tr>`).join('') + '</tbody>';

  const anova = d.anova_top || [];
  document.getElementById('anovaTable').innerHTML =
    '<thead><tr><th>#</th><th>Feature</th><th class="num">ANOVA F</th><th class="num">Mutual Info</th></tr></thead><tbody>' +
    anova.map((r, i) => `<tr><td class="num">${i+1}</td><td><code>${r.feature}</code></td><td class="num">${r.anova_f.toFixed(1)}</td><td class="num">${r.mutual_info.toFixed(3)}</td></tr>`).join('') + '</tbody>';

  const figs = d.figures || [];
  document.getElementById('figCountLbl').textContent = `${figs.length} benchmark figures`;
  document.getElementById('figGrid').innerHTML = figs.map(f => `
    <div class="fig-card" onclick="openFig('${f.url}', '${f.title.replace(/'/g, "\\'")}', '${f.caption.replace(/'/g, "\\'")}')">
      <img src="${f.url}" alt="${f.title}" loading="lazy" />
      <div class="fig-meta"><h4>${f.title}</h4><p>${f.caption}</p></div>
    </div>
  `).join('') || '<div class="empty-state">No figures found. Run python main.py benchmark to create them.</div>';
}

async function compareHosts() {
  const card = document.getElementById('hostCmpCard');
  card.style.display = 'block';
  const out = document.getElementById('hostCmpOut');
  out.textContent = 'Running QPSK, OFDM, and DSSS comparison…';
  let d;
  try {
  const res = await fetch('/api/compare-hosts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jammer: document.getElementById('jammerSel').value,
      snr_db: parseFloat(document.getElementById('snrRange').value),
      jsr_db: parseFloat(document.getElementById('jsrRange').value),
      num_samples: parseInt(document.getElementById('durSel').value, 10),
      model: document.getElementById('modelSel').value
    })
  });
  d = await res.json();
  } catch (_) { out.textContent = 'Comparison failed. Check that the server is running.'; return; }
  if (d.status !== 'ok') { out.textContent = d.message || 'Comparison failed.'; return; }
  document.getElementById('hostCmpSub').textContent = `${d.jammer} · SNR ${d.snr_db} dB · JSR ${d.jsr_db} dB`;
  const maxBer = Math.max(0.05, ...d.hosts.map(h => h.ber));
  out.innerHTML = d.hosts.map(h => {
    const pct = Math.min(100, (h.ber / maxBer) * 100);
    return `<div class="prob-row" style="grid-template-columns:70px 1fr 180px;">
      <strong>${h.host.toUpperCase()}</strong>
      <div class="bar-track"><div class="bar-fill ${h.host === 'dsss' ? 'hit' : 'bad'}" style="width:${pct.toFixed(1)}%"></div></div>
      <span style="font-family:var(--mono); text-align:right;">${(h.ber*100).toFixed(2)}% BER (${h.ml})</span>
    </div>`;
  }).join('');
}

function drawEmptyCanvas(id, message) {
  const p = prepCanvas(id);
  if (!p) return;
  delete plotMeta[id];
  p.ctx.clearRect(0, 0, p.w, p.h);
  p.ctx.fillStyle = palette().muted;
  p.ctx.font = '12px sans-serif';
  p.ctx.textAlign = 'center';
  p.ctx.fillText(message, p.w / 2, p.h / 2);
}

function renderHardwarePage(d) {
  if (!d) return;
  if (d.mode !== 'esp32') {
    drawEmptyCanvas('cHwTime', 'No ESP32 capture yet');
    drawEmptyCanvas('cHwPsd', 'No ESP32 capture yet');
    return;
  }
  drawTimeCanvas('cHwTime', 'cHwTime', d, false, false);
  drawPsdCanvas('cHwPsd', 'cHwPsd', d, false);
  if (d.mode === 'esp32') {
    document.getElementById('hwInterp').innerHTML =
      `<strong>Live ESP32 Capture (${d.port}):</strong> ${d.num_samples} ADC samples at ${(d.fs_hz/1000).toFixed(1)} kHz. Detection: <strong>${d.detection.jammed ? 'Jamming Detected' : 'Clean Signal'}</strong> · Analytical: <strong>${d.analytical_display}</strong> · ML: <strong>${d.ml_display}</strong>.`;
  }
}

function openFig(url, title, cap) {
  document.getElementById('modalImg').src = url;
  document.getElementById('modalCap').innerHTML = `<strong>${title}</strong> — ${cap}`;
  document.getElementById('figModal').classList.add('open');
}

/* ---------------- HISTORY & CORE EXECUTION ---------------- */
function recordHistory(d) {
  historyRows.unshift({
    id: iterCount,
    source: d.mode === 'esp32' ? `ESP32 (${d.port})` : 'Simulated',
    host: d.mode === 'esp32' ? 'ADC' : d.host.toUpperCase(),
    trueLbl: d.true_display || '--',
    snrJsr: d.mode === 'sim' ? `${d.snr_db} / ${d.jsr_db} dB` : `${d.signal_power_db.toFixed(1)} dB`,
    det: d.detection.jammed ? 'Jammed' : 'Clean',
    tier: d.status_tier,
    ana: d.analytical_display,
    ml: d.ml_display,
    ber: d.ber === null ? 'HIL' : `${(d.ber * 100).toFixed(2)}%`,
    ms: `${d.timings_ms.total_ms || 0} ms`
  });
  if (historyRows.length > 10) historyRows.pop();
  document.getElementById('historyBody').innerHTML = historyRows.map(r => `
    <tr>
      <td class="num">${r.id}</td>
      <td>${r.source}</td>
      <td>${r.host}</td>
      <td>${r.trueLbl}</td>
      <td>${r.snrJsr}</td>
      <td><span class="tag ${r.tier}">${r.det}</span></td>
      <td>${r.ana}</td>
      <td><strong>${r.ml}</strong></td>
      <td class="num">${r.ber}</td>
      <td class="num">${r.ms}</td>
    </tr>
  `).join('');
}

function clearHistory() {
  historyRows.length = 0;
  document.getElementById('historyBody').innerHTML = '<tr><td colspan="10" class="empty-state">History cleared. New analyses will appear here.</td></tr>';
}

function renderActivePageVisuals() {
  if (!lastData) return;
  if (activePage === 'overview') renderOverviewPage(lastData);
  if (activePage === 'simulator') renderSimulatorPage(lastData);
  if (activePage === 'spectrum') renderSpectrumPage(lastData);
  if (activePage === 'features') renderFeaturesPage(lastData);
  if (activePage === 'classification') renderClassificationPage(lastData);
  if (activePage === 'performance') renderPerformancePage();
  if (activePage === 'hardware') renderHardwarePage(lastData);
}

function attachHover(canvasId, tipId, formatter) {
  const c = document.getElementById(canvasId), tip = document.getElementById(tipId);
  if (!c || !tip) return;
  c.addEventListener('mousemove', e => {
    const m = plotMeta[canvasId];
    if (!m) return;
    const rect = c.getBoundingClientRect(), px = e.clientX - rect.left, py = e.clientY - rect.top, { box } = m;
    if (px < box.x || px > box.x + box.w || py < box.y || py > box.y + box.h) {
      tip.style.display = 'none';
      if (hoverState[canvasId]?.active) { hoverState[canvasId] = { active: false }; m.draw(); }
      return;
    }
    hoverState[canvasId] = { active: true, px, py };
    m.draw();
    tip.textContent = formatter(m, (px - box.x) / box.w, 1 - (py - box.y) / box.h);
    tip.style.display = 'block';
  });
  c.addEventListener('mouseleave', () => {
    tip.style.display = 'none';
    const m = plotMeta[canvasId];
    if (hoverState[canvasId]?.active) { hoverState[canvasId] = { active: false }; if (m) m.draw(); }
  });
}

async function runIteration() {
  const errBanner = document.getElementById('errBanner');
  errBanner.style.display = 'none';
  setLoading(true);

  const payload = {
    mode,
    host: document.getElementById('hostSel').value,
    jammer: document.getElementById('jammerSel').value,
    snr_db: parseFloat(document.getElementById('snrRange').value),
    jsr_db: parseFloat(document.getElementById('jsrRange').value),
    num_samples: parseInt(document.getElementById('durSel').value, 10),
    model: document.getElementById('modelSel').value,
    port: document.getElementById('portSel').value,
    baudrate: parseInt(document.getElementById('baudInp').value || '921600', 10)
  };
  document.getElementById('cmModelSel').value = payload.model;

  try {
    const res = await fetch('/api/analyze', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const d = await res.json();
    if (d.status !== 'ok') {
      showError(d.message || 'Unable to analyze frame.');
      setLoading(false);
      return;
    }

    lastData = d;
    iterCount += 1;
    updateSourceIndicators();

    const tier = d.status_tier || (d.detection.jammed ? 'jammed' : 'clean');
    const detPill = document.getElementById('detPill');
    detPill.className = 'status-pill ' + tier;
    detPill.textContent = tier === 'clean' ? 'Clean signal' : (tier === 'warning' ? 'Interference warning' : 'Jamming detected');
    reportTier(tier, d);

    document.getElementById('sbHost').textContent = d.mode === 'sim' ? d.host.toUpperCase() : 'ESP32';
    document.getElementById('sbTrue').textContent = d.true_display || 'ADC Capture';
    document.getElementById('sbMl').textContent = d.ml_display;
    document.getElementById('sbBer').textContent = d.ber === null ? 'HIL' : `${(d.ber * 100).toFixed(2)}%`;

    recordHistory(d);
    renderActivePageVisuals();
    renderMathIn(document.getElementById('page-' + activePage));
  } catch (_) {
    showError('Connection error: check that the local server (python main.py demo) is running.');
  } finally {
    setLoading(false);
  }
}

window.addEventListener('resize', renderActivePageVisuals);
window.addEventListener('DOMContentLoaded', () => {
  const timeTip = (m, tx) => {
    const idx = Math.min(m.wf.t_ms.length - 1, Math.max(0, Math.round(tx * (m.wf.t_ms.length - 1))));
    return `t=${m.wf.t_ms[idx].toFixed(2)} ms | |r|=${m.wf.env[idx].toFixed(2)}`;
  };
  const psdTip = (m, tx) => {
    const idx = Math.min(m.psd.freq_khz.length - 1, Math.max(0, Math.round(tx * (m.psd.freq_khz.length - 1))));
    return `f=${m.psd.freq_khz[idx].toFixed(1)} kHz | PSD=${m.psd.power_db[idx].toFixed(1)} dB`;
  };
  attachHover('cOvTime', 'tipOvTime', timeTip);
  const stftTip = (m, tx, ty) => {
    const cols = m.spec.t_ms.length, rows = m.spec.freq_khz.length;
    const col = Math.min(cols - 1, Math.max(0, Math.floor(tx * cols)));
    const row = Math.min(rows - 1, Math.max(0, Math.floor(ty * rows)));
    return `t=${m.spec.t_ms[col].toFixed(2)} ms | f=${m.spec.freq_khz[row].toFixed(0)} kHz | ${m.spec.db[row][col].toFixed(1)} dB`;
  };
  attachHover('cOvStft', 'tipOvStft', stftTip);
  attachHover('cSimTime', 'tipSimTime', timeTip);
  attachHover('cSpTime', 'tipSpTime', timeTip);
  attachHover('cHwTime', 'tipHwTime', timeTip);
  attachHover('cOvPsd', 'tipOvPsd', psdTip);
  attachHover('cSimPsd', 'tipSimPsd', psdTip);
  attachHover('cSpPsd', 'tipSpPsd', psdTip);
  attachHover('cHwPsd', 'tipHwPsd', psdTip);
  attachHover('cSpStft', 'tipSpStft', stftTip);
  attachHover('cCyclic', 'tipCyclic', (m, tx) => {
    const idx = Math.min(m.cy.alpha_khz.length - 1, Math.max(0, Math.round(tx * (m.cy.alpha_khz.length - 1))));
    return `α=${m.cy.alpha_khz[idx].toFixed(1)} kHz | |F{r²}|=${m.cy.sq_norm[idx].toFixed(1)}×`;
  });

  renderMathIn(document.body);
  loadFeatureSpace();
  loadReportData();
  refreshPorts();
  runIteration();
});
