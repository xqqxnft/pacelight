import test from 'node:test';
import assert from 'node:assert/strict';
import { BreathingPacer, PHASE, ConsentRequiredError, computeTarget, leadDownRate, DEFAULTS, VALIDATION } from '../src/pacer.js';

const T0 = 1_000_000;

function run(p, from, to, step, reading) {
  let snap;
  for (let t = from; t <= to; t += step) {
    if (reading) p.ingest(typeof reading === 'function' ? reading(t) : reading, t);
    snap = p.tick(t);
  }
  return snap;
}

const good = { breathingRate: 15, breathingConfidence: 80, breathingStable: true };

test('consent gate: cannot start without consent', () => {
  const p = new BreathingPacer();
  assert.equal(p.snapshot(T0).phase, PHASE.AWAITING_CONSENT);
  assert.throws(() => p.start(T0), ConsentRequiredError);
  p.ingest(good, T0);
  assert.equal(p.calibrationSamples.length, 0, 'readings ignored before consent');
  p.giveConsent(T0);
  assert.equal(p.snapshot(T0).phase, PHASE.READY);
  p.start(T0);
  assert.equal(p.phase, PHASE.CALIBRATING);
});

test('withdrawing consent stops and resets', () => {
  const p = new BreathingPacer();
  p.giveConsent(T0); p.start(T0);
  p.withdrawConsent(T0 + 1000);
  assert.equal(p.consentGiven, false);
  assert.equal(p.phase, PHASE.AWAITING_CONSENT);
  assert.throws(() => p.start(T0 + 2000), ConsentRequiredError);
});

test('calibration: baseline is the median of reliable breathing readings over 20 s', () => {
  const p = new BreathingPacer();
  p.giveConsent(T0); p.start(T0);
  const rates = [14, 15, 16, 15, 14, 30, 15];
  let i = 0;
  for (let t = T0; t < T0 + 20_000; t += 1000) {
    const rate = rates[i++ % rates.length];
    // the 30 is low-confidence and must be ignored
    p.ingest({ breathingRate: rate, breathingConfidence: rate === 30 ? 20 : 75 }, t);
    const s = p.tick(t);
    assert.equal(s.phase, PHASE.CALIBRATING);
  }
  const s = p.tick(T0 + 20_000);
  assert.equal(s.phase, PHASE.PACING);
  assert.equal(s.baselineSource, 'measured');
  assert.ok(Math.abs(s.baseline - 15) < 0.01, 'baseline ' + s.baseline);
  assert.ok(Math.abs(s.guideBpm - s.baseline) < 1e-9, 'guide starts at baseline');
  assert.ok(Math.abs(s.target - 12) < 0.01, 'target ' + s.target);
});

test('calibration extends, then falls back to a neutral pace when nothing reliable arrived', () => {
  const p = new BreathingPacer();
  p.giveConsent(T0); p.start(T0);
  let s = run(p, T0, T0 + 25_000, 500, { breathingRate: 18, breathingConfidence: 10 });
  assert.equal(s.phase, PHASE.CALIBRATING, 'still waiting for reliable readings');
  s = run(p, T0 + 25_500, T0 + 40_000, 500);
  assert.equal(s.phase, PHASE.PACING);
  assert.equal(s.baselineSource, 'default');
  assert.equal(s.baseline, DEFAULTS.defaultBaselineBpm);
});

test('calibration uses SDK warm-up readings (confidence 0) as a labelled provisional baseline', () => {
  const p = new BreathingPacer();
  p.giveConsent(T0); p.start(T0);
  // Values from the verified SDK run: confidence stays 0 for the first ~30 s.
  const warm = [23.9, 20.2, 19.7, 22.2, 26.8];
  warm.forEach((v, i) => { p.ingest({ breathingRate: v, breathingConfidence: 0, breathingStable: false }, T0 + 10_000 + i * 1500); p.tick(T0 + 10_000 + i * 1500); });
  const s = p.tick(T0 + 20_000);
  assert.equal(s.phase, PHASE.PACING);
  assert.equal(s.baselineSource, 'warmup');
  assert.ok(Math.abs(s.baseline - 22.2) < 1e-9);
  assert.ok(Math.abs(s.target - 18.2) < 1e-9);
  assert.equal(s.confidenceWarmingUp, true);
  // confidence 0 during warm-up is not treated as "low"
  assert.equal(p.tick(T0 + 25_000).phase, PHASE.PACING);
});

test('target is clamped: never below 6, never above baseline', () => {
  assert.equal(computeTarget(6.5), 6);
  assert.equal(computeTarget(5), 5, 'baseline below floor: do not speed up');
  assert.equal(computeTarget(30), 26);
  assert.equal(computeTarget(15), 12);
});

test('lead-down curve: smooth, monotonic, from baseline to target over 3 minutes', () => {
  assert.equal(leadDownRate(15, 12, 0), 15);
  assert.equal(leadDownRate(15, 12, 1), 12);
  assert.ok(Math.abs(leadDownRate(15, 12, 0.5) - 13.5) < 1e-9);
  assert.ok(leadDownRate(15, 12, 0.1) > 14.7, 'gentle start');

  const p = new BreathingPacer();
  p.giveConsent(T0); p.start(T0);
  run(p, T0, T0 + 20_000, 1000, good);
  const start = T0 + 20_000;
  let prev = Infinity;
  const seen = [];
  for (let t = start; t <= start + 180_000; t += 1000) {
    p.ingest(good, t);
    const s = p.tick(t);
    assert.ok(s.guideBpm <= prev + 1e-9, 'monotonic');
    assert.ok(s.guideBpm >= 6, 'never below 6');
    prev = s.guideBpm;
    seen.push(s.guideBpm);
  }
  assert.ok(Math.abs(seen[0] - 15) < 0.05);
  assert.ok(Math.abs(seen.at(-1) - 12) < 0.05, 'ends at target ' + seen.at(-1));
});

test('low confidence pauses adaptive pacing and explains why; resumes smoothly', () => {
  const p = new BreathingPacer();
  p.giveConsent(T0); p.start(T0);
  run(p, T0, T0 + 20_000, 1000, good);
  const start = T0 + 20_000;
  run(p, start, start + 60_000, 500, good);
  const beforePause = p.guideBpm;
  const progressBefore = p.progress;

  const low = { breathingRate: 15, breathingConfidence: 20 };
  let s = run(p, start + 60_500, start + 70_000, 500, low);
  assert.equal(s.phase, PHASE.PAUSED_SIGNAL);
  assert.equal(s.pause.kind, 'low_confidence');
  assert.match(s.pause.text, /confidence is low/);
  assert.ok(Math.abs(s.guideBpm - beforePause) < 1e-9, 'guide frozen during pause');

  // recover
  s = run(p, start + 70_500, start + 71_000, 500, good);
  assert.equal(s.phase, PHASE.PACING);
  assert.ok(Math.abs(s.guideBpm - beforePause) < 0.05, 'no jump on resume');
  s = run(p, start + 71_500, start + 80_000, 500, good);
  assert.ok(s.leadDownProgress < progressBefore + (10_000 / 180_000) + 0.01, 'paused time not counted: ' + s.leadDownProgress);
  assert.ok(s.guideBpm < beforePause, 'lead-down continues after recovery');
});

test('validation codes map to lighting / motion reasons', () => {
  const p = new BreathingPacer();
  p.giveConsent(T0); p.start(T0);
  run(p, T0, T0 + 20_000, 1000, good);
  const start = T0 + 20_000;
  run(p, start, start + 5_000, 500, good);
  p.ingest({ validationCode: VALIDATION.kTooDark, validationHint: 'too dark' }, start + 5_000);
  let s = run(p, start + 5_500, start + 9_000, 500, good);
  assert.equal(s.phase, PHASE.PAUSED_SIGNAL);
  assert.equal(s.pause.kind, 'lighting');

  p.ingest({ validationCode: VALIDATION.kOk }, start + 9_000);
  s = run(p, start + 9_500, start + 10_000, 500, good);
  assert.equal(s.phase, PHASE.PACING);

  p.ingest({ validationCode: VALIDATION.kExcessiveMotion }, start + 10_500);
  s = p.tick(start + 10_600);
  assert.equal(s.phase, PHASE.PAUSED_SIGNAL);
  assert.equal(s.pause.kind, 'motion');
});

test('user pause / resume and stop', () => {
  const p = new BreathingPacer();
  p.giveConsent(T0); p.start(T0);
  run(p, T0, T0 + 20_000, 1000, good);
  p.pause(T0 + 21_000);
  assert.equal(p.phase, PHASE.PAUSED_USER);
  const g = p.guideBpm;
  run(p, T0 + 21_100, T0 + 30_000, 500, good);
  assert.equal(p.guideBpm, g);
  p.resume(T0 + 30_000);
  assert.equal(p.phase, PHASE.PACING);
  p.stop(T0 + 31_000);
  assert.equal(p.phase, PHASE.STOPPED);
});

test('breath cue cycles Inhale / Hold / Exhale', () => {
  const p = new BreathingPacer();
  p.giveConsent(T0); p.start(T0);
  run(p, T0, T0 + 20_000, 1000, good);
  const cues = new Set();
  for (let t = T0 + 20_100; t < T0 + 30_000; t += 100) { p.ingest(good, t); cues.add(p.tick(t).cue); }
  assert.deepEqual([...cues].sort(), ['Exhale', 'Hold', 'Inhale']);
});
