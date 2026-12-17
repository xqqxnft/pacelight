// Real @smartspectra/node-sdk (3.5.0) integration for PaceLight.
//
// Verified against the installed package:
//   js/index.d.ts          SmartSpectraSDK, options, useFile/useCamera, events, enums
//   js/messages/index.d.ts decodeMetrics(buf) -> presage.smartspectra.Metrics
//   js/messages/generated.d.ts protobuf field names
//
// The API key is read from the environment only. It is never logged or sent to the UI.

import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import {
  SmartSpectraSDK,
  ProcessingStatus,
  ValidationCode,
  SmartSpectraErrorCode,
  CameraSelection,
  breathingMetrics,
  cardioMetrics,
} from '@smartspectra/node-sdk';
import { decodeMetrics } from '@smartspectra/node-sdk/messages';

export const FILE_MODE_LABEL =
  'Pre-recorded CC BY 4.0 clip (MCD-rPPG), replayed in real time — not a live measurement of the operator';

const ERROR_NAMES = Object.fromEntries(Object.entries(SmartSpectraErrorCode).map(([k, v]) => [v, k]));
const VALIDATION_NAMES = Object.fromEntries(Object.entries(ValidationCode).map(([k, v]) => [v, k]));
const STATUS_NAMES = Object.fromEntries(Object.entries(ProcessingStatus).map(([k, v]) => [v, k]));

/** protobufjs may hand int64 timestamps back as Long objects. */
function toNum(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'object' && typeof v.toNumber === 'function') return v.toNumber();
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function last(arr) {
  return Array.isArray(arr) && arr.length ? arr[arr.length - 1] : null;
}

function series(arr, withConfidence) {
  if (!Array.isArray(arr)) return [];
  return arr.map((m) => ({
    t: toNum(m.timestamp),
    value: typeof m.value === 'number' ? m.value : null,
    stable: typeof m.stable === 'boolean' ? m.stable : null,
    ...(withConfidence ? { confidence: typeof m.confidence === 'number' ? m.confidence : null } : {}),
  }));
}

/** Turn a decoded Metrics message into a plain, UI-friendly object. */
export function extractMetrics(m) {
  const bRate = last(m?.breathing?.rate);
  const pRate = last(m?.cardio?.pulseRate);
  return {
    breathing: bRate ? {
      rate: typeof bRate.value === 'number' ? bRate.value : null,
      confidence: typeof bRate.confidence === 'number' ? bRate.confidence : null,
      stable: typeof bRate.stable === 'boolean' ? bRate.stable : null,
      t: toNum(bRate.timestamp),
    } : null,
    pulse: pRate ? {
      rate: typeof pRate.value === 'number' ? pRate.value : null,
      confidence: typeof pRate.confidence === 'number' ? pRate.confidence : null,
      stable: typeof pRate.stable === 'boolean' ? pRate.stable : null,
      t: toNum(pRate.timestamp),
    } : null,
    breathingWave: series(m?.breathing?.upperTrace, false),
    pulseWave: series(m?.cardio?.arterialPressureTrace, true),
  };
}

/** Frames-per-second of a clip, via ffprobe; falls back to 30. */
export function probeFps(file) {
  try {
    const out = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=r_frame_rate', '-of', 'csv=p=0', file], { encoding: 'utf8' }).trim();
    const [n, d] = out.split('/').map(Number);
    const fps = d ? n / d : n;
    if (Number.isFinite(fps) && fps > 0) return fps;
  } catch { /* ffprobe missing or unreadable file */ }
  return 30;
}

export class PresageRunner extends EventEmitter {
  /**
   * @param {object} opts
   * @param {string} [opts.apiKey]           from process.env.SMARTSPECTRA_API_KEY
   * @param {boolean} [opts.enableTelemetry] default false
   */
  constructor({ apiKey = process.env.SMARTSPECTRA_API_KEY, enableTelemetry = false } = {}) {
    super();
    this.apiKey = apiKey || '';
    this.enableTelemetry = enableTelemetry === true; // off unless explicitly enabled
    this.sdk = null;
    this.mode = null;
    this.running = false;
    this.sawRunning = false;
  }

  get hasApiKey() { return this.apiKey.length > 0; }

  /**
   * @param {'file'|'camera'} mode
   * @param {object} options
   * @param {boolean} options.consentGiven  must be true
   * @param {string} [options.clipPath]     required for file mode
   * @param {boolean} [options.liveCameraChosen] must be true for camera mode
   * @param {number} [options.maxDurationMs]
   */
  async start(mode, options = {}) {
    if (options.consentGiven !== true) {
      const e = new Error('Consent is required before any measurement can start.');
      e.code = 'CONSENT_REQUIRED';
      throw e;
    }
    if (this.running) throw Object.assign(new Error('A measurement is already running.'), { code: 'ALREADY_RUNNING' });
    if (mode !== 'file' && mode !== 'camera') throw Object.assign(new Error('Unknown input mode.'), { code: 'BAD_MODE' });
    if (mode === 'camera' && options.liveCameraChosen !== true) {
      throw Object.assign(new Error('Live camera is only used when you explicitly choose it.'), { code: 'CAMERA_NOT_CHOSEN' });
    }
    if (!this.hasApiKey) {
      throw Object.assign(new Error('SMARTSPECTRA_API_KEY is not set. Add it to your local .env file.'), { code: 'NO_API_KEY' });
    }
    if (mode === 'file') {
      if (!options.clipPath || !fs.existsSync(options.clipPath)) {
        throw Object.assign(new Error('Sample clip not found. Run scripts/fetch_samples.sh first.'), { code: 'NO_CLIP' });
      }
    }

    const sdk = new SmartSpectraSDK({
      apiKey: this.apiKey,
      requestedMetrics: [...breathingMetrics, ...cardioMetrics],
      enableTelemetry: this.enableTelemetry,
    });
    this.sdk = sdk;
    this.mode = mode;

    sdk.on('metrics', (buf, timestampUs) => {
      try {
        const decoded = decodeMetrics(buf);
        this.emit('metrics', { ...extractMetrics(decoded), eventTimestampUs: toNum(timestampUs) });
      } catch (err) {
        this.emit('decodeError', err);
      }
    });
    sdk.on('validationStatus', (code, timestampUs, hint) => {
      this.emit('validation', { code, name: VALIDATION_NAMES[code] || String(code), hint: hint || '', t: toNum(timestampUs) });
    });
    sdk.on('error', (code, message, retryable) => {
      this.emit('sdkError', { code, name: ERROR_NAMES[code] || String(code), message, retryable });
    });
    sdk.on('processingStatus', (status) => {
      this.emit('status', { status, name: STATUS_NAMES[status] || String(status) });
      // The SDK reports kIdle once before kStarting/kRunning; only an idle/error after
      // kRunning means the input really ended (verified on a real run).
      if (status === ProcessingStatus.kRunning) this.sawRunning = true;
      if (this.running && this.sawRunning && (status === ProcessingStatus.kIdle || status === ProcessingStatus.kError)) {
        this.running = false;
        this.emit('ended', { status: STATUS_NAMES[status] });
      }
    });

    if (mode === 'file') {
      const fps = probeFps(options.clipPath);
      const interframeDelayMs = Math.max(1, Math.round(1000 / fps)); // replay at the clip's real-time speed
      const fileOpts = { interframeDelayMs };
      if (options.maxDurationMs) fileOpts.maxDurationMs = options.maxDurationMs;
      sdk.useFile(path.resolve(options.clipPath), fileOpts);
      this.fps = fps;
    } else {
      sdk.useCamera(CameraSelection.default);
    }

    this.running = true;
    this.sawRunning = false;
    try {
      sdk.start();
    } catch (err) {
      this.running = false;
      await this.destroy();
      throw err;
    }
    return { mode, fps: this.fps ?? null, telemetry: this.enableTelemetry };
  }

  async stop() {
    if (!this.sdk) return;
    try { await this.sdk.stopAsync(); } catch { /* already stopped */ }
    this.running = false;
  }

  async destroy() {
    if (!this.sdk) return;
    const sdk = this.sdk;
    this.sdk = null;
    this.running = false;
    try { await sdk.destroy(); } catch { /* ignore */ }
  }
}
