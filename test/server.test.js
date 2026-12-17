import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { WebSocket } from 'ws';
import { createApp, FILE_MODE_LABEL } from '../src/server.js';

class FakeRunner extends EventEmitter {
  constructor(hasApiKey = true) { super(); this.hasApiKey = hasApiKey; this.started = null; }
  async start(mode, opts) { this.started = { mode, opts }; return { mode }; }
  async stop() {}
  async destroy() {}
}

async function boot(opts = {}) {
  const resultsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pacelight-'));
  const clip = path.join(resultsDir, 'clip.mp4');
  fs.writeFileSync(clip, 'x');
  const fake = opts.fake || new FakeRunner();
  const ctx = createApp({ resultsDir, clipPath: clip, runnerFactory: async () => fake, tickMs: 50, ...opts });
  await new Promise((r) => ctx.server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + ctx.server.address().port;
  return { ctx, base, fake, resultsDir };
}
const post = (base, p, body) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) });

test('server starts, serves UI and reports consent-first state', async () => {
  const { ctx, base } = await boot();
  try {
    const html = await (await fetch(base + '/')).text();
    assert.match(html, /Consent and Data Handling/);
    const s = await (await fetch(base + '/api/state')).json();
    assert.equal(s.pacer.consentGiven, false);
    assert.equal(s.pacer.phase, 'awaiting_consent');
    assert.equal(s.session.telemetry, 'OFF');
    assert.equal(s.session.storage, 'Local memory only');
  } finally { await ctx.close(); }
});

test('session start is refused before consent (HTTP 403)', async () => {
  const { ctx, base, fake } = await boot();
  try {
    const r = await post(base, '/api/session/start', { mode: 'file' });
    assert.equal(r.status, 403);
    assert.equal((await r.json()).code, 'CONSENT_REQUIRED');
    assert.equal(fake.started, null);
  } finally { await ctx.close(); }
});

test('after consent, file session starts; metrics flow into pacer; export + delete', async () => {
  const { ctx, base, fake, resultsDir } = await boot();
  try {
    assert.equal((await post(base, '/api/consent', { agree: true })).status, 200);
    const cam = await post(base, '/api/session/start', { mode: 'camera' });
    assert.equal(cam.status, 400, 'camera needs explicit choice');
    const r = await post(base, '/api/session/start', { mode: 'file' });
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.equal(body.session.fileLabel, FILE_MODE_LABEL);
    assert.equal(fake.started.mode, 'file');
    assert.equal(fake.started.opts.consentGiven, true);

    fake.emit('metrics', {
      breathing: { rate: 14, confidence: 70, stable: true },
      pulse: { rate: 72, confidence: 65, stable: true },
      breathingWave: [{ t: 1, value: 0.2 }],
      pulseWave: [{ t: 1, value: 0.5 }],
    });
    const s = await (await fetch(base + '/api/state')).json();
    assert.equal(s.pacer.signal.breathingRate, 14);
    assert.equal(s.pacer.signal.pulseRate, 72);

    const ex = await (await post(base, '/api/export')).json();
    assert.ok(fs.existsSync(path.join(resultsDir, ex.file)));
    const list = await (await fetch(base + '/api/exports')).json();
    assert.equal(list.files.length, 1);
    const del = await fetch(base + '/api/exports/' + ex.file, { method: 'DELETE' });
    assert.equal(del.status, 200);
    assert.equal(fs.readdirSync(resultsDir).filter((f) => f.endsWith('.json')).length, 0);
    const bad = await fetch(base + '/api/exports/..%2Fpackage.json', { method: 'DELETE' });
    assert.ok(bad.status === 400 || bad.status === 404);

    await post(base, '/api/session/pause');
    assert.equal((await (await fetch(base + '/api/state')).json()).pacer.phase, 'paused_user');
    await post(base, '/api/session/stop');
    assert.equal((await (await fetch(base + '/api/state')).json()).pacer.phase, 'stopped');
  } finally { await ctx.close(); }
});

test('waveform chunks are de-duplicated by timestamp before streaming', async () => {
  const { ctx, base, fake } = await boot();
  try {
    await post(base, '/api/consent', { agree: true });
    await post(base, '/api/session/start', { mode: 'file' });
    fake.emit('metrics', { breathing: null, pulse: null, breathingWave: [{ t: 1, value: 0.1 }, { t: 2, value: 0.2 }], pulseWave: [] });
    fake.emit('metrics', { breathing: null, pulse: null, breathingWave: [{ t: 2, value: 0.2 }, { t: 3, value: 0.3 }], pulseWave: [] });
    assert.deepEqual(ctx.state.waves.breathing.map((p) => p.t), [1, 2, 3]);
  } finally { await ctx.close(); }
});

test('missing API key is reported clearly (409)', async () => {
  const { ctx, base } = await boot({ fake: new FakeRunner(false) });
  try {
    await post(base, '/api/consent', { agree: true });
    const r = await post(base, '/api/session/start', { mode: 'file' });
    assert.equal(r.status, 409);
    assert.equal((await r.json()).code, 'NO_API_KEY');
  } finally { await ctx.close(); }
});

test('websocket: consent gate and state streaming', async () => {
  const { ctx, base } = await boot();
  try {
    const ws = new WebSocket(base.replace('http', 'ws') + '/ws');
    const msgs = [];
    ws.on('message', (d) => msgs.push(JSON.parse(String(d))));
    await new Promise((r) => ws.on('open', r));
    ws.send(JSON.stringify({ action: 'start', mode: 'file' }));
    await new Promise((r) => setTimeout(r, 200));
    assert.ok(msgs.some((m) => m.type === 'error' && m.code === 'CONSENT_REQUIRED'));
    ws.send(JSON.stringify({ action: 'consent', agree: true }));
    await new Promise((r) => setTimeout(r, 200));
    assert.ok(msgs.some((m) => m.type === 'state' && m.pacer.consentGiven === true));
    ws.close();
  } finally { await ctx.close(); }
});

test('real PresageRunner refuses to start without consent and without an API key', async () => {
  const { PresageRunner } = await import('../src/presageRunner.js');
  const r = new PresageRunner({ apiKey: '' });
  await assert.rejects(() => r.start('file', { consentGiven: false }), (e) => e.code === 'CONSENT_REQUIRED');
  await assert.rejects(() => r.start('camera', { consentGiven: true }), (e) => e.code === 'CAMERA_NOT_CHOSEN');
  await assert.rejects(() => r.start('file', { consentGiven: true, clipPath: 'nope.mp4' }), (e) => e.code === 'NO_API_KEY');
  assert.equal(r.enableTelemetry, false);
});

test('decodeMetrics from @smartspectra/node-sdk/messages round-trips real protobuf fields', async () => {
  const { Metrics, decodeMetrics } = await import('@smartspectra/node-sdk/messages');
  const msg = Metrics.fromObject({
    breathing: { rate: [{ value: 13.5, confidence: 77, stable: true, timestamp: 123 }], upperTrace: [{ value: 0.4, timestamp: 124 }] },
    cardio: { pulseRate: [{ value: 70, confidence: 60, stable: true }], arterialPressureTrace: [{ value: 0.1, confidence: 50 }] },
  });
  const buf = Metrics.encode(msg).finish();
  const { extractMetrics } = await import('../src/presageRunner.js');
  const out = extractMetrics(decodeMetrics(buf));
  assert.equal(out.breathing.rate, 13.5);
  assert.equal(out.breathing.confidence, 77);
  assert.equal(out.breathing.t, 123);
  assert.equal(out.pulse.rate, 70);
  assert.equal(out.breathingWave.length, 1);
  assert.equal(out.pulseWave.length, 1);
});
