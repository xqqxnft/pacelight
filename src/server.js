// PaceLight local server: Express + WebSocket on 127.0.0.1 only.
import 'dotenv/config';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import express from 'express';
import { WebSocketServer } from 'ws';
import { BreathingPacer, ConsentRequiredError, PHASE } from './pacer.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(__dirname, '..');
export const FILE_MODE_LABEL =
  'Pre-recorded CC BY 4.0 clip (MCD-rPPG), replayed in real time — not a live measurement of the operator';

const EXPORT_RE = /^pacelight-session-[0-9TZ-]+\.json$/;

export function createApp(opts = {}) {
  const resultsDir = opts.resultsDir || path.join(ROOT, 'results');
  const clipPath = opts.clipPath ?? process.env.SAMPLE_CLIP_PATH ?? path.join(ROOT, 'samples', '1020_FullHDwebcam_before_90s.mp4');
  const enableTelemetry = opts.enableTelemetry ?? (String(process.env.ENABLE_TELEMETRY || 'false').toLowerCase() === 'true');
  const tickMs = opts.tickMs ?? 100;
  const runnerFactory = opts.runnerFactory || (async () => {
    const { PresageRunner } = await import('./presageRunner.js');
    return new PresageRunner({ enableTelemetry });
  });

  const pacer = new BreathingPacer(opts.pacerOptions);
  const state = {
    mode: null,
    sdkRunning: false,
    sdkStatus: 'idle',
    message: null,
    lastError: null,
    waves: { breathing: [], pulse: [] },
    history: [],
    validation: null,
  };
  let runner = null;
  const clients = new Set();

  function publicState() {
    return {
      type: 'state',
      pacer: pacer.snapshot(Date.now()),
      session: {
        mode: state.mode,
        sdkRunning: state.sdkRunning,
        sdkStatus: state.sdkStatus,
        message: state.message,
        lastError: state.lastError,
        fileLabel: state.mode === 'file' ? FILE_MODE_LABEL : null,
        telemetry: enableTelemetry ? 'ON' : 'OFF',
        storage: 'Local memory only',
        clipAvailable: fs.existsSync(clipPath),
        validation: state.validation,
      },
    };
  }

  function broadcast(obj) {
    const data = JSON.stringify(obj);
    for (const ws of clients) if (ws.readyState === 1) ws.send(data);
  }
  const pushState = () => broadcast(publicState());

  // Verified on a real run: traces arrive as small incremental chunks (upperTrace 1-3
  // points per packet, arterialPressureTrace ~6 points per packet after an initial
  // ~11 s backfill). Chunks can repeat the last timestamp, so keep only points newer
  // than the last one we already have.
  const WAVE_LIMIT = { breathing: 900, pulse: 450 };
  const lastWaveT = { breathing: -Infinity, pulse: -Infinity };
  function pushWave(kind, points) {
    if (!points || !points.length) return;
    const fresh = [];
    for (const p of points) {
      if (typeof p.value !== 'number' || p.t === null) continue;
      if (p.t <= lastWaveT[kind]) continue;
      lastWaveT[kind] = p.t;
      fresh.push(p);
    }
    if (!fresh.length) return;
    const buf = state.waves[kind];
    for (const p of fresh) buf.push(p);
    if (buf.length > WAVE_LIMIT[kind]) buf.splice(0, buf.length - WAVE_LIMIT[kind]);
    broadcast({ type: 'wave', kind, points: fresh });
  }

  async function stopRunner() {
    if (runner) {
      const r = runner;
      runner = null;
      try { await r.stop(); } catch { /* ignore */ }
      try { await r.destroy(); } catch { /* ignore */ }
      state.sdkStatus = 'stopped';
    }
    state.sdkRunning = false;
  }

  async function startSession({ mode = 'file', liveCameraChosen = false } = {}) {
    if (!pacer.consentGiven) throw new ConsentRequiredError();
    if (mode !== 'file' && mode !== 'camera') throw Object.assign(new Error('Unknown input mode.'), { code: 'BAD_MODE' });
    if (mode === 'camera' && liveCameraChosen !== true) {
      throw Object.assign(new Error('Live camera is only used when you explicitly choose it.'), { code: 'CAMERA_NOT_CHOSEN' });
    }
    if (mode === 'file' && !fs.existsSync(clipPath)) {
      throw Object.assign(new Error('Sample clip not found. Run scripts/fetch_samples.sh first.'), { code: 'NO_CLIP' });
    }
    const r = await runnerFactory();
    if (!r.hasApiKey) {
      throw Object.assign(new Error('SMARTSPECTRA_API_KEY is not set. Add it to your local .env file.'), { code: 'NO_API_KEY' });
    }
    await stopRunner();
    runner = r;
    state.mode = mode;
    state.lastError = null;
    state.message = null;
    state.waves = { breathing: [], pulse: [] };
    lastWaveT.breathing = -Infinity; lastWaveT.pulse = -Infinity;
    state.history = [];
    broadcast({ type: 'waves', waves: state.waves });

    r.on('metrics', (m) => {
      if (!pacer.consentGiven || runner !== r) return;
      const reading = {};
      if (m.breathing) {
        reading.breathingRate = m.breathing.rate ?? undefined;
        reading.breathingConfidence = m.breathing.confidence ?? undefined;
        reading.breathingStable = m.breathing.stable ?? undefined;
      }
      if (m.pulse) {
        reading.pulseRate = m.pulse.rate ?? undefined;
        reading.pulseConfidence = m.pulse.confidence ?? undefined;
      }
      pacer.ingest(reading, Date.now());
      pushWave('breathing', m.breathingWave);
      pushWave('pulse', m.pulseWave);
      if (m.breathing || m.pulse) {
        state.history.push({
          at: Date.now(),
          breathingRate: m.breathing?.rate ?? null,
          breathingConfidence: m.breathing?.confidence ?? null,
          pulseRate: m.pulse?.rate ?? null,
          pulseConfidence: m.pulse?.confidence ?? null,
          guideBpm: pacer.guideBpm,
          phase: pacer.phase,
        });
      }
      broadcast({ type: 'metrics', breathing: m.breathing, pulse: m.pulse });
    });
    r.on('validation', (v) => {
      if (runner !== r) return;
      // The SDK sends one validationStatus per frame (~30/s); only broadcast changes.
      const changed = !state.validation || state.validation.code !== v.code || state.validation.hint !== v.hint;
      state.validation = { code: v.code, name: v.name, hint: v.hint };
      pacer.ingest({ validationCode: v.code, validationHint: v.hint }, Date.now());
      if (changed) pushState();
    });
    r.on('status', (s) => { if (runner === r) { state.sdkStatus = s.name; pushState(); } });
    r.on('sdkError', (e) => {
      if (runner !== r) return;
      state.lastError = e.name + ': ' + e.message;
      pushState();
    });
    r.on('ended', () => {
      if (runner !== r) return;
      state.sdkRunning = false;
      state.message = mode === 'file'
        ? 'The pre-recorded clip has ended. The guide keeps its current pace until you stop.'
        : 'Measurement ended.';
      pushState();
    });

    try {
      var info = await r.start(mode, { consentGiven: pacer.consentGiven, clipPath, liveCameraChosen });
    } catch (err) {
      runner = null;
      try { await r.destroy(); } catch { /* ignore */ }
      throw err;
    }
    state.sdkRunning = true;
    pacer.start(Date.now());
    pushState();
    return info;
  }

  const timer = setInterval(() => {
    const before = pacer.phase;
    pacer.tick(Date.now());
    if (pacer.running || before !== pacer.phase) pushState();
    if (pacer.phase === PHASE.FINISHED && runner) stopRunner().then(pushState);
  }, tickMs);
  timer.unref?.();

  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '16kb' }));
  app.use(express.static(path.join(ROOT, 'public')));

  const fail = (res, err) => {
    const code = err?.code || 'ERROR';
    const status = code === 'CONSENT_REQUIRED' ? 403 : (code === 'NO_API_KEY' || code === 'NO_CLIP') ? 409 : 400;
    res.status(status).json({ ok: false, code, error: err?.message || String(err) });
  };

  app.get('/api/state', (req, res) => res.json(publicState()));

  app.post('/api/consent', (req, res) => {
    if (req.body?.agree !== true) return res.status(400).json({ ok: false, error: 'Send {"agree": true} to give consent.' });
    pacer.giveConsent();
    pushState();
    res.json({ ok: true, ...publicState() });
  });

  app.post('/api/consent/withdraw', async (req, res) => {
    await stopRunner();
    pacer.withdrawConsent();
    state.history = [];
    state.waves = { breathing: [], pulse: [] };
    pushState();
    res.json({ ok: true });
  });

  app.post('/api/session/start', async (req, res) => {
    try {
      const info = await startSession({ mode: req.body?.mode || 'file', liveCameraChosen: req.body?.liveCameraChosen === true });
      res.json({ ok: true, info, ...publicState() });
    } catch (err) { fail(res, err); }
  });

  app.post('/api/session/pause', (req, res) => {
    if (!pacer.consentGiven) return fail(res, new ConsentRequiredError());
    if (pacer.phase === PHASE.PAUSED_USER) pacer.resume(); else pacer.pause();
    pushState();
    res.json({ ok: true, ...publicState() });
  });

  app.post('/api/session/stop', async (req, res) => {
    pacer.stop();
    await stopRunner();
    pushState();
    res.json({ ok: true, ...publicState() });
  });

  app.post('/api/export', (req, res) => {
    if (!pacer.consentGiven) return fail(res, new ConsentRequiredError());
    fs.mkdirSync(resultsDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const name = 'pacelight-session-' + stamp + '.json';
    const payload = {
      app: 'PaceLight',
      note: 'Relaxation pacing session readings. Informational wellbeing use only; not a medical measurement.',
      exportedAt: new Date().toISOString(),
      inputMode: state.mode,
      inputLabel: state.mode === 'file' ? FILE_MODE_LABEL : (state.mode === 'camera' ? 'Live camera chosen by the user' : null),
      telemetry: enableTelemetry ? 'ON' : 'OFF',
      summary: { baseline: pacer.baseline, baselineSource: pacer.baselineSource, target: pacer.target },
      readings: state.history,
      events: pacer.events,
    };
    fs.writeFileSync(path.join(resultsDir, name), JSON.stringify(payload, null, 2));
    res.json({ ok: true, file: name });
  });

  app.get('/api/exports', (req, res) => {
    const files = fs.existsSync(resultsDir) ? fs.readdirSync(resultsDir).filter((f) => EXPORT_RE.test(f)) : [];
    res.json({ ok: true, files });
  });

  app.delete('/api/exports/:name', (req, res) => {
    const name = req.params.name;
    if (!EXPORT_RE.test(name)) return res.status(400).json({ ok: false, error: 'Invalid export name.' });
    const p = path.join(resultsDir, name);
    if (!fs.existsSync(p)) return res.status(404).json({ ok: false, error: 'Not found.' });
    fs.unlinkSync(p);
    res.json({ ok: true, deleted: name });
  });

  app.delete('/api/exports', (req, res) => {
    let n = 0;
    if (fs.existsSync(resultsDir)) {
      for (const f of fs.readdirSync(resultsDir)) if (EXPORT_RE.test(f)) { fs.unlinkSync(path.join(resultsDir, f)); n++; }
    }
    state.history = [];
    res.json({ ok: true, deleted: n });
  });

  const server = http.createServer(app);
  const wss = new WebSocketServer({ server, path: '/ws' });
  wss.on('connection', (ws) => {
    clients.add(ws);
    ws.send(JSON.stringify(publicState()));
    ws.send(JSON.stringify({ type: 'waves', waves: state.waves }));
    ws.on('message', async (raw) => {
      let msg;
      try { msg = JSON.parse(String(raw)); } catch { return; }
      const reply = (o) => { if (ws.readyState === 1) ws.send(JSON.stringify(o)); };
      try {
        switch (msg.action) {
          case 'consent':
            if (msg.agree !== true) throw new Error('Consent requires agree: true.');
            pacer.giveConsent(); break;
          case 'start':
            await startSession({ mode: msg.mode || 'file', liveCameraChosen: msg.liveCameraChosen === true }); break;
          case 'pause':
            if (!pacer.consentGiven) throw new ConsentRequiredError();
            if (pacer.phase === PHASE.PAUSED_USER) pacer.resume(); else pacer.pause();
            break;
          case 'stop':
            pacer.stop(); await stopRunner(); break;
          default:
            throw new Error('Unknown action.');
        }
        pushState();
      } catch (err) {
        reply({ type: 'error', code: err.code || 'ERROR', error: err.message });
      }
    });
    ws.on('close', () => clients.delete(ws));
  });

  async function close() {
    clearInterval(timer);
    await stopRunner();
    for (const ws of clients) ws.terminate();
    wss.close();
    await new Promise((res) => server.close(res));
  }

  return { app, server, wss, pacer, state, close, publicState };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const port = Number(process.env.PORT || 3847);
  const host = '127.0.0.1';
  const { server } = createApp();
  server.listen(port, host, () => {
    console.log('PaceLight running at http://' + host + ':' + port);
    if (!process.env.SMARTSPECTRA_API_KEY) console.log('Note: SMARTSPECTRA_API_KEY is not set; sessions cannot start until it is added to .env.');
  });
}
