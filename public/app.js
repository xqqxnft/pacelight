/* PaceLight UI. Talks to the local server over WebSocket + REST. */
(() => {
  const $ = (id) => document.getElementById(id);
  const FILE_LABEL = 'Pre-recorded CC BY 4.0 clip (MCD-rPPG), replayed in real time — not a live measurement of the operator';

  const ui = {
    consent: $('consent'), app: $('app'), agree: $('agree'),
    banner: $('file-banner'), startPanel: $('start-panel'), startFile: $('start-file'), startCamera: $('start-camera'),
    clipWarning: $('clip-warning'),
    orb: $('orb'), ring: $('ring-progress'), cue: $('cue'), guide: $('guide-rate'), phaseLabel: $('phase-label'),
    calib: $('calib'), calibMeter: $('calib-meter'), calibFill: $('calib-fill'), pauseNote: $('pause-note'),
    pause: $('pause'), stop: $('stop'), exportBtn: $('export'), withdraw: $('withdraw'),
    sound: $('toggle-sound'), motion: $('toggle-motion'), contrast: $('toggle-contrast'),
    tBreath: $('t-breath'), tPulse: $('t-pulse'), tBase: $('t-baseline'), tTarget: $('t-target'),
    confMeter: $('conf-meter'), confFill: $('conf-fill'), tConf: $('t-conf'), tPconf: $('t-pconf'),
    tValid: $('t-valid'), tInput: $('t-input'), tTelemetry: $('t-telemetry'), tStorage: $('t-storage'),
    exports: $('exports'), live: $('live'), alert: $('alert'),
    camDialog: $('camera-dialog'), camConfirm: $('camera-confirm'), camCancel: $('camera-cancel'),
  };

  let ws = null;
  let latest = null;
  const waves = { breathing: [], pulse: [] };
  let lastCue = null;
  let lastPhase = null;

  // Preferences
  const prefs = {
    sound: false,
    motion: window.matchMedia('(prefers-reduced-motion: reduce)').matches,
    contrast: false,
  };
  function applyPrefs() {
    document.body.classList.toggle('reduced-motion', prefs.motion);
    document.body.classList.toggle('high-contrast', prefs.contrast);
    ui.sound.setAttribute('aria-pressed', String(prefs.sound));
    ui.sound.innerHTML = 'Sound: ' + (prefs.sound ? 'on' : 'off') + ' <kbd>M</kbd>';
    ui.motion.setAttribute('aria-pressed', String(prefs.motion));
    ui.motion.innerHTML = 'Reduced motion: ' + (prefs.motion ? 'on' : 'off') + ' <kbd>R</kbd>';
    ui.contrast.setAttribute('aria-pressed', String(prefs.contrast));
    ui.contrast.innerHTML = 'High contrast: ' + (prefs.contrast ? 'on' : 'off') + ' <kbd>H</kbd>';
  }

  function announce(text) { ui.live.textContent = text; }
  let alertTimer;
  function showError(text) {
    ui.alert.textContent = text; ui.alert.hidden = false;
    clearTimeout(alertTimer); alertTimer = setTimeout(() => { ui.alert.hidden = true; }, 6000);
  }

  async function api(path, method = 'POST', body) {
    const res = await fetch(path, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) { showError(data.error || ('Request failed (' + res.status + ')')); }
    if (data.pacer) render({ pacer: data.pacer, session: data.session });
    return data;
  }

  function connect() {
    ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws');
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.type === 'state') render(m);
      else if (m.type === 'wave') { const lim = m.kind === 'pulse' ? 450 : 900; waves[m.kind].push(...m.points); if (waves[m.kind].length > lim) waves[m.kind].splice(0, waves[m.kind].length - lim); }
      else if (m.type === 'waves') { waves.breathing = m.waves.breathing || []; waves.pulse = m.waves.pulse || []; }
      else if (m.type === 'error') showError(m.error);
    };
    ws.onclose = () => setTimeout(connect, 1500);
  }
  function send(msg) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg)); else showError('Not connected to the local server.'); }

  const fmt = (v, unit) => (v === null || v === undefined ? '—' : Number(v).toFixed(1) + (unit ? ' ' + unit : ''));
  const PHASE_TEXT = {
    awaiting_consent: '', ready: 'Ready when you are.', calibrating: 'Calibrating: finding your natural pace',
    pacing: 'Guiding: following you, then gently leading',
    paused_signal: 'Adaptive pacing paused — signal not clear enough', paused_user: 'Paused by you',
    finished: 'Session complete. Well done.', stopped: 'Session stopped.',
  };
  const RUNNING = ['calibrating', 'pacing', 'paused_signal', 'paused_user'];

  function render(s) {
    latest = s;
    const p = s.pacer, sess = s.session;
    if (p.consentGiven) { ui.consent.hidden = true; ui.app.hidden = false; }
    else { ui.consent.hidden = false; ui.app.hidden = true; }

    ui.banner.hidden = sess.mode !== 'file';
    if (sess.mode === 'file') ui.banner.textContent = sess.fileLabel || FILE_LABEL;
    const running = RUNNING.includes(p.phase);
    ui.startPanel.hidden = running;
    ui.clipWarning.hidden = sess.clipAvailable !== false;
    ui.pause.disabled = !running;
    ui.stop.disabled = !running;
    ui.pause.innerHTML = (p.phase === 'paused_user' ? 'Resume' : 'Pause') + ' <kbd>Space</kbd>';

    ui.calib.hidden = p.phase !== 'calibrating';
    if (p.phase === 'calibrating') {
      const pct = Math.round((p.calibrationProgress || 0) * 100);
      ui.calibFill.style.width = pct + '%';
      ui.calibMeter.setAttribute('aria-valuenow', String(pct));
    }

    if (p.pause) {
      ui.pauseNote.hidden = false;
      ui.pauseNote.textContent = p.phase === 'paused_signal'
        ? 'Adaptive pacing is paused: ' + p.pause.text + ' The guide holds its current pace and continues smoothly once the signal is clear again.'
        : p.pause.text;
    } else ui.pauseNote.hidden = true;

    // Ring + cue
    const circ = 2 * Math.PI * 88;
    if (p.guideBpm && p.phase !== 'calibrating') {
      ui.cue.textContent = p.phase === 'paused_user' ? 'Paused' : (p.cue || '');
      ui.guide.textContent = 'guide ' + p.guideBpm.toFixed(1) + ' breaths/min';
      ui.ring.style.strokeDashoffset = String(circ * (1 - p.ringPhase));
      const within = p.cueWithin || 0;
      let scale = 1;
      if (p.cue === 'Inhale') scale = 0.72 + 0.28 * within;
      else if (p.cue === 'Hold') scale = 1;
      else if (p.cue === 'Exhale') scale = 1 - 0.28 * within;
      document.documentElement.style.setProperty('--orb-scale', scale.toFixed(3));
    } else {
      ui.cue.textContent = p.phase === 'calibrating' ? 'Breathe naturally' : (p.phase === 'finished' ? 'Complete' : 'Ready');
      ui.guide.textContent = '—';
      ui.ring.style.strokeDashoffset = String(circ);
      document.documentElement.style.setProperty('--orb-scale', '0.85');
    }
    let label = PHASE_TEXT[p.phase] || '';
    if (sess.message) label += (label ? ' · ' : '') + sess.message;
    ui.phaseLabel.textContent = label;

    if (p.cue && p.cue !== lastCue && running) { lastCue = p.cue; announce(p.cue); playCue(p.cue); }
    if (p.phase !== lastPhase) {
      if (lastPhase !== null && PHASE_TEXT[p.phase]) announce(PHASE_TEXT[p.phase] + (p.pause && p.phase === 'paused_signal' ? '. ' + p.pause.text : ''));
      lastPhase = p.phase;
    }

    // Transparency
    const sig = p.signal;
    ui.tBreath.textContent = fmt(sig.breathingRate, '/min');
    ui.tPulse.textContent = fmt(sig.pulseRate, 'bpm');
    const SRC = { measured: '', warmup: ' (early readings)', default: ' (neutral default)' };
    ui.tBase.textContent = p.baseline === null ? '—' : fmt(p.baseline, '/min') + (SRC[p.baselineSource] || '');
    ui.tTarget.textContent = fmt(p.target, '/min');
    const c = sig.breathingConfidence;
    ui.tConf.textContent = c === null ? '—' : (p.confidenceWarmingUp ? 'warming up (~30 s)' : Math.round(c) + '%' + (c >= 45 ? ' · SDK stable' : ''));
    ui.confFill.style.width = (c === null ? 0 : Math.max(0, Math.min(100, c))) + '%';
    ui.confMeter.setAttribute('aria-valuenow', String(c === null ? 0 : Math.round(c)));
    ui.tPconf.textContent = sig.pulseConfidence === null ? '—' : Math.round(sig.pulseConfidence) + '%';
    const v = sess.validation;
    ui.tValid.textContent = !v ? (sess.sdkRunning ? 'OK' : '—') : (v.code === 0 ? 'OK' : (v.hint || v.name));
    ui.tInput.textContent = sess.mode === 'file' ? 'Pre-recorded clip (replay)' : sess.mode === 'camera' ? 'Live camera (chosen by you)' : '—';
    ui.tTelemetry.textContent = sess.telemetry;
    ui.tStorage.textContent = sess.storage;
    if (sess.lastError) ui.phaseLabel.textContent = 'SDK error: ' + sess.lastError;
  }

  // Charts
  function drawChart(canvas, points, color) {
    const ctx = canvas.getContext('2d');
    const w = canvas.width, h = canvas.height;
    ctx.clearRect(0, 0, w, h);
    const vals = points.map((p) => p.value).filter((v) => typeof v === 'number');
    if (vals.length < 2) {
      ctx.fillStyle = '#a9b8c6'; ctx.font = '14px sans-serif'; ctx.fillText('Waiting for signal…', 12, h / 2);
      return;
    }
    let min = Math.min(...vals), max = Math.max(...vals);
    if (max - min < 1e-6) { max += 1; min -= 1; }
    ctx.strokeStyle = document.body.classList.contains('high-contrast') ? '#ffffff' : color;
    ctx.lineWidth = 2; ctx.beginPath();
    vals.forEach((v, i) => {
      const x = (i / (vals.length - 1)) * w;
      const y = h - 8 - ((v - min) / (max - min)) * (h - 16);
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    });
    ctx.stroke();
  }
  function drawLoop() {
    drawChart($('breath-chart'), waves.breathing, '#6fd3c7');
    drawChart($('pulse-chart'), waves.pulse, '#f2c078');
    requestAnimationFrame(drawLoop);
  }

  // Gentle audio cue (Web Audio)
  let audio = null;
  function playCue(cue) {
    if (!prefs.sound || cue === 'Hold') return;
    try {
      audio = audio || new (window.AudioContext || window.webkitAudioContext)();
      const osc = audio.createOscillator();
      const gain = audio.createGain();
      osc.type = 'sine';
      osc.frequency.value = cue === 'Inhale' ? 440 : 330;
      const t = audio.currentTime;
      gain.gain.setValueAtTime(0.0001, t);
      gain.gain.exponentialRampToValueAtTime(0.08, t + 0.08);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.6);
      osc.connect(gain).connect(audio.destination);
      osc.start(t); osc.stop(t + 0.65);
    } catch { /* audio unavailable */ }
  }

  // Exports list
  async function refreshExports() {
    const data = await (await fetch('/api/exports')).json();
    ui.exports.innerHTML = '';
    const title = document.createElement('p');
    title.textContent = data.files.length ? 'Local exports:' : 'No local exports.';
    ui.exports.appendChild(title);
    if (!data.files.length) return;
    const ul = document.createElement('ul');
    for (const f of data.files) {
      const li = document.createElement('li');
      const span = document.createElement('span'); span.textContent = f;
      const del = document.createElement('button');
      del.textContent = 'Delete'; del.setAttribute('aria-label', 'Delete export ' + f);
      del.onclick = async () => { await api('/api/exports/' + encodeURIComponent(f), 'DELETE'); announce('Export deleted.'); refreshExports(); };
      li.append(span, del); ul.appendChild(li);
    }
    ui.exports.appendChild(ul);
    const all = document.createElement('button');
    all.textContent = 'Delete all exports';
    all.onclick = async () => { await api('/api/exports', 'DELETE'); announce('All exports deleted.'); refreshExports(); };
    ui.exports.appendChild(all);
  }

  // Actions
  ui.agree.onclick = async () => { await api('/api/consent', 'POST', { agree: true }); announce('Consent recorded. Choose your input.'); ui.startFile.focus(); };
  ui.startFile.onclick = () => send({ action: 'start', mode: 'file' });
  ui.startCamera.onclick = () => ui.camDialog.showModal();
  ui.camCancel.onclick = () => ui.camDialog.close();
  ui.camConfirm.onclick = () => { ui.camDialog.close(); send({ action: 'start', mode: 'camera', liveCameraChosen: true }); };
  ui.pause.onclick = () => send({ action: 'pause' });
  ui.stop.onclick = () => send({ action: 'stop' });
  ui.exportBtn.onclick = async () => { const d = await api('/api/export'); if (d.ok) { announce('Session exported locally as ' + d.file); refreshExports(); } };
  ui.withdraw.onclick = async () => { send({ action: 'stop' }); await api('/api/consent/withdraw'); waves.breathing = []; waves.pulse = []; };
  ui.sound.onclick = () => { prefs.sound = !prefs.sound; applyPrefs(); };
  ui.motion.onclick = () => { prefs.motion = !prefs.motion; applyPrefs(); };
  ui.contrast.onclick = () => { prefs.contrast = !prefs.contrast; applyPrefs(); };

  document.addEventListener('keydown', (e) => {
    if (!latest || !latest.pacer.consentGiven) return;
    const tag = (e.target.tagName || '').toLowerCase();
    if (e.code === 'Space' && tag !== 'button' && tag !== 'input') { e.preventDefault(); if (!ui.pause.disabled) send({ action: 'pause' }); return; }
    if (e.key === 'Escape') { if (ui.camDialog.open) return; if (!ui.stop.disabled) send({ action: 'stop' }); return; }
    const k = e.key.toLowerCase();
    if (tag === 'input' || tag === 'textarea') return;
    if (k === 'm') ui.sound.click();
    else if (k === 'r') ui.motion.click();
    else if (k === 'h') ui.contrast.click();
  });

  applyPrefs();
  ui.agree.focus({ preventScroll: true });
  connect();
  refreshExports();
  requestAnimationFrame(drawLoop);
})();
