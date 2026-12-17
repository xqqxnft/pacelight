// Short real SDK run against the sample clip; records message structure (never the key).
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { SmartSpectraSDK, ProcessingStatus, breathingMetrics, cardioMetrics } from '@smartspectra/node-sdk';
import { decodeMetrics } from '@smartspectra/node-sdk/messages';

const clip = process.argv[2] || 'samples/1020_FullHDwebcam_before_90s.mp4';
const maxDurationMs = Number(process.argv[3] || 55000);
const out = process.argv[4] || 'results/probe-raw.json';
const toNum = (v) => (v && typeof v.toNumber === 'function' ? v.toNumber() : (v == null ? null : Number(v)));
const events = [];
const t0 = Date.now();
const sdk = new SmartSpectraSDK({ apiKey: process.env.SMARTSPECTRA_API_KEY, requestedMetrics: process.env.PROBE_METRICS ? process.env.PROBE_METRICS.split(',').map(Number) : [...breathingMetrics, ...cardioMetrics], enableTelemetry: false });
const summ = (arr, conf) => Array.isArray(arr) && arr.length ? { n: arr.length, firstT: toNum(arr[0].timestamp), lastT: toNum(arr.at(-1).timestamp), last: { value: arr.at(-1).value, stable: arr.at(-1).stable, ...(conf ? { confidence: arr.at(-1).confidence } : {}) } } : { n: 0 };
sdk.on('metrics', (buf, ts) => {
  const m = decodeMetrics(buf);
  events.push({ type: 'metrics', wall: Date.now() - t0, ts: toNum(ts),
    bRate: summ(m.breathing?.rate, true), upper: summ(m.breathing?.upperTrace), lower: summ(m.breathing?.lowerTrace),
    pRate: summ(m.cardio?.pulseRate, true), apt: summ(m.cardio?.arterialPressureTrace, true), hrv: summ(m.cardio?.hrv, true) });
});
sdk.on('validationStatus', (code, ts, hint) => events.push({ type: 'validation', wall: Date.now() - t0, code, ts: toNum(ts), hint }));
sdk.on('error', (code, message, retryable) => events.push({ type: 'error', wall: Date.now() - t0, code, message, retryable }));
const done = new Promise((res) => {
  let started = false;
  sdk.on('processingStatus', (s) => {
    events.push({ type: 'status', wall: Date.now() - t0, s });
    if (s === ProcessingStatus.kRunning) started = true;
    if (started && (s === ProcessingStatus.kIdle || s === ProcessingStatus.kError)) res();
  });
});
sdk.useFile(path.resolve(clip), { interframeDelayMs: 33, maxDurationMs });
sdk.start();
const to = setTimeout(() => { events.push({ type: 'timeout' }); sdk.stop(); }, maxDurationMs + 60000);
await done; clearTimeout(to);
await sdk.destroy();
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, JSON.stringify(events, null, 1));
console.log('events', events.length, 'metrics', events.filter(e => e.type === 'metrics').length, 'wall', Date.now() - t0);
