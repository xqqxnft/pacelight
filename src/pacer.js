// PaceLight breathing pacer engine.
// Pure logic: no SDK, no I/O, no timers. The caller feeds it time and SDK readings.
//
// Language contract: this module only talks about relaxation / wellbeing pacing.
// It makes no medical, diagnostic or treatment claims.

export const PHASE = Object.freeze({
  AWAITING_CONSENT: 'awaiting_consent',
  READY: 'ready',
  CALIBRATING: 'calibrating',
  PACING: 'pacing',
  PAUSED_SIGNAL: 'paused_signal',
  PAUSED_USER: 'paused_user',
  FINISHED: 'finished',
  STOPPED: 'stopped',
});

export const DEFAULTS = Object.freeze({
  calibrationMs: 20_000,          // read the person's own breathing rate
  calibrationExtendMs: 20_000,    // extra time if too few reliable readings arrived
  minCalibrationSamples: 3,
  leadDownMs: 180_000,            // 3 minutes of gentle lead-down
  holdMs: 60_000,                 // hold the target pace afterwards
  minGuideBpm: 6,                 // the guide never goes slower than this
  maxGuideBpm: 24,                // ...or faster than this
  defaultBaselineBpm: 12,         // neutral starting pace if calibration had no reliable reading
  slowdownFraction: 0.2,          // target = baseline * (1 - 0.2)
  maxSlowdownBpm: 4,              // ...but never more than 4 breaths/min below baseline
  // Breathing-rate confidence (0-100) from the SDK. The SDK marks a reading "stable"
  // at >= 45, but in practice (verified run) confidence stays at 0 for roughly the
  // first 30 s ("warm-up") and then often sits in the 30s-40s range on webcam footage.
  stableConfidence: 45,           // shown in the UI as the SDK's own stability line
  calibrationConfidence: 30,      // readings at or above this count as confident during calibration
  pauseConfidence: 25,            // below this (after warm-up) adaptive pacing pauses
  minWarmupSamples: 3,            // warm-up readings needed for a provisional baseline
  inhaleFraction: 0.4,
  holdFraction: 0.1,
  resumeBlendMs: 5_000,           // smooth re-join after a signal pause
  validationGraceMs: 2_500,       // ignore very brief validation blips
});

// ValidationCode values from @smartspectra/node-sdk 3.5.0 (js/index.d.ts).
export const VALIDATION = Object.freeze({
  kOk: 0,
  kNoFaceFound: 1,
  kMultipleFacesFound: 2,
  kFaceNotCentered: 3,
  kFaceSizeOutOfRange: 4,
  kTooDark: 5,
  kTooBright: 6,
  kChestNotVisible: 7,
  kCameraTuning: 10,
  kFrameRateTooLow: 11,
  kExcessiveMotion: 12,
  kFaceTooClose: 13,
  kFaceTooFar: 14,
  kFaceTooHigh: 15,
  kFaceTooLow: 16,
  kFaceNotForward: 17,
});

const VALIDATION_REASON = {
  1: { kind: 'framing', text: 'No face is visible in the frame.' },
  2: { kind: 'framing', text: 'More than one face is visible.' },
  3: { kind: 'framing', text: 'The face is not centered.' },
  4: { kind: 'framing', text: 'The face size is outside the usable range.' },
  5: { kind: 'lighting', text: 'The lighting is too dark.' },
  6: { kind: 'lighting', text: 'The lighting is too bright.' },
  7: { kind: 'framing', text: 'The chest is not visible.' },
  10: { kind: 'signal', text: 'The camera is still adjusting.' },
  11: { kind: 'signal', text: 'The frame rate is too low for a steady reading.' },
  12: { kind: 'motion', text: 'There is too much movement.' },
  13: { kind: 'framing', text: 'The face is too close.' },
  14: { kind: 'framing', text: 'The face is too far away.' },
  15: { kind: 'framing', text: 'The face is too high in the frame.' },
  16: { kind: 'framing', text: 'The face is too low in the frame.' },
  17: { kind: 'framing', text: 'The face is not facing forward.' },
};

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const lerp = (a, b, t) => a + (b - a) * t;
/** Smoothstep easing: gentle start and gentle finish. */
export const smoothstep = (t) => { t = clamp(t, 0, 1); return t * t * (3 - 2 * t); };

export function median(values) {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** Comfortable slower target, clamped so the guide never drops below minGuideBpm. */
export function computeTarget(baseline, cfg = DEFAULTS) {
  const drop = Math.min(baseline * cfg.slowdownFraction, cfg.maxSlowdownBpm);
  // If the baseline itself is below the floor, keep the target at the baseline (never speed up).
  return clamp(baseline - drop, Math.min(cfg.minGuideBpm, baseline), baseline);
}

/** Lead-down curve: baseline at progress 0, target at progress 1, smooth in between. */
export function leadDownRate(baseline, target, progress) {
  return lerp(baseline, target, smoothstep(progress));
}

export class ConsentRequiredError extends Error {
  constructor(msg = 'Consent is required before any measurement can start.') {
    super(msg);
    this.name = 'ConsentRequiredError';
    this.code = 'CONSENT_REQUIRED';
  }
}

export class BreathingPacer {
  constructor(options = {}) {
    this.cfg = { ...DEFAULTS, ...options };
    this.consentGiven = false;
    this.reset();
  }

  reset() {
    this.phase = this.consentGiven ? PHASE.READY : PHASE.AWAITING_CONSENT;
    this.startedAt = null;
    this.lastTickAt = null;
    this.pausedAccumMs = 0;
    this.pauseStartedAt = null;
    this.signalPausedMs = 0;
    this.signalPausedFrom = null;
    this.pacingStartedAtActive = 0;
    this.progress = null;
    this.calibrationSamples = [];
    this.warmupSamples = [];
    this.confidenceSeen = false;    // becomes true once the SDK reports a non-zero confidence
    this.baseline = null;
    this.baselineSource = null;
    this.target = null;
    this.guideBpm = null;
    this.ringPhase = 0;
    this.latest = { breathingRate: null, breathingConfidence: null, breathingStable: null, pulseRate: null, pulseConfidence: null };
    this.validation = { code: 0, hint: '', since: null };
    this.pauseInfo = null;
    this.resumeBlend = null;
    this.userPausedFrom = null;
    this.events = [];
  }

  giveConsent(now = Date.now()) {
    this.consentGiven = true;
    if (this.phase === PHASE.AWAITING_CONSENT) this.phase = PHASE.READY;
    this._log(now, 'consent_given');
    return this.snapshot(now);
  }

  withdrawConsent(now = Date.now()) {
    this.consentGiven = false;
    this.reset();
    this._log(now, 'consent_withdrawn');
    return this.snapshot(now);
  }

  get running() {
    return [PHASE.CALIBRATING, PHASE.PACING, PHASE.PAUSED_SIGNAL, PHASE.PAUSED_USER].includes(this.phase);
  }

  start(now = Date.now()) {
    if (!this.consentGiven) throw new ConsentRequiredError();
    if (this.running) return this.snapshot(now);
    this.reset();
    this.phase = PHASE.CALIBRATING;
    this.startedAt = now;
    this.lastTickAt = now;
    this._log(now, 'session_started');
    return this.snapshot(now);
  }

  pause(now = Date.now()) {
    if (this.phase === PHASE.CALIBRATING || this.phase === PHASE.PACING || this.phase === PHASE.PAUSED_SIGNAL) {
      this.userPausedFrom = this.phase;
      this.phase = PHASE.PAUSED_USER;
      this.pauseStartedAt = now;
      this._log(now, 'paused_by_user');
    }
    return this.snapshot(now);
  }

  resume(now = Date.now()) {
    if (this.phase === PHASE.PAUSED_USER) {
      this.pausedAccumMs += now - (this.pauseStartedAt ?? now);
      this.pauseStartedAt = null;
      this.phase = this.userPausedFrom || PHASE.PACING;
      if (this.phase === PHASE.PAUSED_SIGNAL) this.pauseStartedAt = now;
      this.userPausedFrom = null;
      this._log(now, 'resumed_by_user');
    }
    return this.snapshot(now);
  }

  stop(now = Date.now()) {
    if (this.running) {
      this.phase = PHASE.STOPPED;
      this._log(now, 'session_stopped');
    }
    return this.snapshot(now);
  }

  /** Feed a decoded SDK reading. Fields are optional; pass only what arrived. */
  ingest(reading, now = Date.now()) {
    if (!this.consentGiven) return;
    const r = reading || {};
    if (Number.isFinite(r.breathingRate)) this.latest.breathingRate = r.breathingRate;
    if (Number.isFinite(r.breathingConfidence)) {
      this.latest.breathingConfidence = r.breathingConfidence;
      if (r.breathingConfidence > 0) this.confidenceSeen = true;
    }
    if (typeof r.breathingStable === 'boolean') this.latest.breathingStable = r.breathingStable;
    if (Number.isFinite(r.pulseRate)) this.latest.pulseRate = r.pulseRate;
    if (Number.isFinite(r.pulseConfidence)) this.latest.pulseConfidence = r.pulseConfidence;
    if (Number.isInteger(r.validationCode)) {
      if (r.validationCode !== this.validation.code) {
        this.validation = { code: r.validationCode, hint: r.validationHint || '', since: now };
      } else if (r.validationHint) {
        this.validation.hint = r.validationHint;
      }
    }
    if (this.phase === PHASE.CALIBRATING && Number.isFinite(r.breathingRate) && r.breathingRate > 0) {
      const conf = Number.isFinite(r.breathingConfidence) ? r.breathingConfidence : null;
      const framingOk = this.validation.code === VALIDATION.kOk;
      if (framingOk) {
        const reliable = conf !== null ? conf >= this.cfg.calibrationConfidence : r.breathingStable === true;
        if (reliable) this.calibrationSamples.push(r.breathingRate);
        else if (conf === 0 && !this.confidenceSeen) this.warmupSamples.push(r.breathingRate);
      }
    }
  }

  /** Why the signal is currently not reliable enough, or null when it is fine. */
  signalIssue(now = Date.now()) {
    const v = this.validation;
    if (v.code !== VALIDATION.kOk) {
      const held = v.since === null ? Infinity : now - v.since;
      if (held >= this.cfg.validationGraceMs || v.code === VALIDATION.kExcessiveMotion) {
        const reason = VALIDATION_REASON[v.code] || { kind: 'signal', text: v.hint || 'The signal is not clear.' };
        return { ...reason, code: v.code };
      }
    }
    const c = this.latest.breathingConfidence;
    if (c !== null && this.confidenceSeen && c < this.cfg.pauseConfidence) {
      return { kind: 'low_confidence', text: `Breathing signal confidence is low (${Math.round(c)}%).`, code: v.code };
    }
    return null;
  }

  _elapsedActive(now) {
    let paused = this.pausedAccumMs;
    if (this.phase === PHASE.PAUSED_USER) paused += now - (this.pauseStartedAt ?? now);
    return now - this.startedAt - paused;
  }

  _finishCalibration(now) {
    const med = median(this.calibrationSamples);
    const warm = median(this.warmupSamples);
    if (med !== null && this.calibrationSamples.length >= this.cfg.minCalibrationSamples) {
      this.baseline = med;
      this.baselineSource = 'measured';
    } else if (warm !== null && this.warmupSamples.length >= this.cfg.minWarmupSamples) {
      // SDK confidence is still warming up: use the median of the early readings and say so.
      this.baseline = warm;
      this.baselineSource = 'warmup';
    } else {
      const elapsed = this._elapsedActive(now);
      if (elapsed < this.cfg.calibrationMs + this.cfg.calibrationExtendMs) return false;
      this.baseline = med ?? this.cfg.defaultBaselineBpm;
      this.baselineSource = med !== null ? 'measured' : 'default';
    }
    this.baseline = clamp(this.baseline, this.cfg.minGuideBpm, this.cfg.maxGuideBpm);
    this.target = computeTarget(this.baseline, this.cfg);
    this.guideBpm = this.baseline;
    this.pacingStartedAtActive = this._elapsedActive(now);
    this.phase = PHASE.PACING;
    this._log(now, 'calibration_done', { baseline: this.baseline, target: this.target, source: this.baselineSource });
    return true;
  }

  _pacingProgress(now) {
    let active = this._elapsedActive(now) - this.pacingStartedAtActive - (this.signalPausedMs || 0);
    if (this.phase === PHASE.PAUSED_SIGNAL && this.pauseStartedAt !== null) active -= now - this.pauseStartedAt;
    return clamp(active / this.cfg.leadDownMs, 0, 1);
  }

  /** Advance time. Call regularly (e.g. every 100 ms). */
  tick(now = Date.now()) {
    if (!this.running || this.startedAt === null) { this.lastTickAt = now; return this.snapshot(now); }
    const dt = Math.max(0, now - (this.lastTickAt ?? now));
    this.lastTickAt = now;

    if (this.phase === PHASE.PAUSED_USER) return this.snapshot(now);

    const issue = this.signalIssue(now);

    if (this.phase === PHASE.PAUSED_SIGNAL) {
      if (!issue) {
        this.signalPausedMs = (this.signalPausedMs || 0) + (now - (this.pauseStartedAt ?? now));
        this.pauseStartedAt = null;
        this.phase = this.signalPausedFrom || PHASE.PACING;
        this.signalPausedFrom = null;
        this.resumeBlend = { from: this.guideBpm, startedAt: now };
        this._log(now, 'signal_recovered');
      }
    } else if (issue && this.phase === PHASE.PACING) {
      this.phase = PHASE.PAUSED_SIGNAL;
      this.signalPausedFrom = PHASE.PACING;
      this.pauseStartedAt = now;
      this.pauseInfo = issue;
      this._log(now, 'signal_pause', issue);
    }
    if (this.phase === PHASE.PAUSED_SIGNAL && issue) this.pauseInfo = issue;

    if (this.phase === PHASE.CALIBRATING && this._elapsedActive(now) >= this.cfg.calibrationMs) {
      this._finishCalibration(now);
    }

    if (this.phase === PHASE.PACING) {
      this.pauseInfo = null;
      const progress = this._pacingProgress(now);
      let desired = leadDownRate(this.baseline, this.target, progress);
      if (this.resumeBlend) {
        const t = (now - this.resumeBlend.startedAt) / this.cfg.resumeBlendMs;
        if (t >= 1) this.resumeBlend = null;
        else desired = lerp(this.resumeBlend.from, desired, smoothstep(t));
      }
      this.guideBpm = clamp(desired, Math.min(this.cfg.minGuideBpm, this.baseline), this.cfg.maxGuideBpm);
      this.progress = progress;

      const active = this._elapsedActive(now) - this.pacingStartedAtActive - (this.signalPausedMs || 0);
      if (active >= this.cfg.leadDownMs + this.cfg.holdMs) {
        this.phase = PHASE.FINISHED;
        this._log(now, 'session_finished');
      }
    }

    if (this.guideBpm && this.phase !== PHASE.CALIBRATING) {
      this.ringPhase = (this.ringPhase + (dt / 60_000) * this.guideBpm) % 1;
    }
    return this.snapshot(now);
  }

  breathCue() {
    if (!this.guideBpm) return null;
    const p = this.ringPhase;
    const inh = this.cfg.inhaleFraction;
    const holdEnd = inh + this.cfg.holdFraction;
    if (p < inh) return { cue: 'Inhale', within: p / inh };
    if (p < holdEnd) return { cue: 'Hold', within: (p - inh) / this.cfg.holdFraction };
    return { cue: 'Exhale', within: (p - holdEnd) / (1 - holdEnd) };
  }

  snapshot(now = Date.now()) {
    const cue = this.phase === PHASE.CALIBRATING ? null : this.breathCue();
    let calibProgress = null;
    if (this.phase === PHASE.CALIBRATING && this.startedAt !== null) {
      calibProgress = clamp(this._elapsedActive(now) / this.cfg.calibrationMs, 0, 1);
    }
    return {
      phase: this.phase,
      consentGiven: this.consentGiven,
      calibrationProgress: calibProgress,
      calibrationSamples: this.calibrationSamples.length,
      warmupSamples: this.warmupSamples.length,
      confidenceWarmingUp: !this.confidenceSeen,
      baseline: this.baseline,
      baselineSource: this.baselineSource,
      target: this.target,
      guideBpm: this.guideBpm,
      leadDownProgress: this.progress ?? null,
      ringPhase: this.ringPhase,
      cue: cue ? cue.cue : null,
      cueWithin: cue ? cue.within : null,
      pause: this.phase === PHASE.PAUSED_SIGNAL ? this.pauseInfo : (this.phase === PHASE.PAUSED_USER ? { kind: 'user', text: 'Paused by you.' } : null),
      signal: {
        breathingRate: this.latest.breathingRate,
        breathingConfidence: this.latest.breathingConfidence,
        pulseRate: this.latest.pulseRate,
        pulseConfidence: this.latest.pulseConfidence,
        validationCode: this.validation.code,
        validationHint: this.validation.hint,
        issue: this.signalIssue(now),
      },
    };
  }

  _log(t, type, detail) { this.events.push({ t, type, ...(detail ? { detail } : {}) }); }
}
