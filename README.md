# PaceLight

**A consent-first breathing pacer that follows you, then gently leads.**

PaceLight is a relaxation and wellbeing pacing app built on the [Presage SmartSpectra](https://smartspectra.presagetech.com/) Node.js SDK. It reads the breathing rate and pulse reported by the SDK, spends 20 seconds learning the person's own breathing pace, and then guides a breathing ring from that pace toward a slightly slower, comfortable rhythm over three minutes.

What makes it different from a fixed-tempo breathing coach:

- **It starts from your pace.** The guide begins at the pace measured during calibration, not at a preset rhythm.
- **It is transparent.** A panel shows the raw SDK breathing rate, pulse rate, the confidence of each reading, the SDK's signal check, telemetry status and where data is stored.
- **It pauses when the signal is unclear.** If confidence drops or the SDK reports a lighting, framing or movement problem, adaptive pacing pauses, the reason is shown, and pacing resumes smoothly when the signal recovers.
- **It is local and consent-first.** Nothing is processed before you agree, and readings stay in local memory unless you export them yourself.

PaceLight is for general wellbeing and relaxation pacing only. It does not provide medical advice.

## Requirements

- Node.js 20 or newer (developed and tested on Node 24)
- A platform supported by `@smartspectra/node-sdk` (Linux x64 needs glibc 2.35+)
- A SmartSpectra API key from the Presage developer portal
- ffmpeg / ffprobe (only for preparing the sample clip and computing its real-time replay speed)
- Internet access: the SDK authenticates online; there is no offline mode
- A Vulkan driver for pulse metrics. On a headless Linux machine without a GPU, install Mesa's software Vulkan driver (lavapipe), e.g. `sudo apt-get install mesa-vulkan-drivers` on Debian/Ubuntu. Without it the SDK logs `Vulkan is not available` for its pulse model and the session ends with `kProcessingFailed` after a few seconds. Breathing-only sessions work without it.

## Setup

```bash
npm install
cp .env.example .env        # then put your key in SMARTSPECTRA_API_KEY
scripts/fetch_samples.sh    # downloads and converts one MCD-rPPG clip into samples/
npm start                   # http://127.0.0.1:3847
```

`npm run demo:file` starts the same server and prints the pre-recorded-clip label and any missing prerequisites.

Open http://127.0.0.1:3847, read the **Consent and Data Handling** screen, choose **I agree, continue**, then **Start with pre-recorded clip**.

### Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `SMARTSPECTRA_API_KEY` | — | SmartSpectra API key. Read from the environment or `.env` (gitignored). Never committed. |
| `PORT` | `3847` | Local port. The server binds to `127.0.0.1` only. |
| `ENABLE_TELEMETRY` | `false` | SDK telemetry. Stays off unless set to exactly `true`. |
| `SAMPLE_CLIP_PATH` | `samples/1020_FullHDwebcam_before_90s.mp4` | Pre-recorded clip used in file-replay mode. |

## How a session works

1. **Consent.** The first screen explains what is measured and how data is handled. Nothing is processed until **I agree, continue** is chosen. The server also refuses to start a session without consent.
2. **Calibration (20 s).** PaceLight collects `breathing.rate` readings while the SDK signal check is OK. Readings with confidence of at least 30 count as confident. In our runs the SDK reported breathing confidence as 0 for roughly the first 30 seconds, so a 20-second calibration usually only sees these early readings. When there are at least three of them, their median becomes a provisional baseline, labelled “early readings” in the UI. Otherwise calibration waits up to 20 s more, and if nothing usable arrives a neutral pace of 12 breaths/min is used and labelled as such.
3. **Lead-down (3 min).** The guide starts at the baseline and eases toward a target that is 20% slower, but at most 4 breaths/min below the baseline, and never below 6 breaths/min. The curve uses smoothstep easing, so it starts and ends gently. The target pace is then held for one minute.
4. **Signal pause.** During pacing, once the SDK has started reporting confidence, if breathing confidence falls below 25, or the SDK reports a validation problem (for example too dark, too bright, excessive motion, face not centered) for more than 2.5 s, adaptive pacing pauses. The ring keeps the current pace, the reason is shown (lighting, motion, framing or low confidence), and the lead-down timeline is frozen. When the signal recovers, the guide blends back into the curve over 5 s.
5. **Stop / withdraw.** Stop ends the session and the SDK measurement. Withdrawing consent stops everything and clears in-memory readings.

Each breath cycle is guided as **Inhale** (40%), **Hold** (10%), **Exhale** (50%).

## Input modes

- **Pre-recorded clip (default).** The SDK's public file input, `sdk.useFile(path, { interframeDelayMs })`, replays a licensed MCD-rPPG clip (CC BY 4.0) at the clip's real-time speed. The UI shows a banner:
  *Pre-recorded CC BY 4.0 clip (MCD-rPPG), replayed in real time — not a live measurement of the operator.*
  The clip is 90 s long, so after it ends the guide keeps its pace until you stop.
- **Live camera (optional).** Only used if you explicitly choose **Use my live camera…** and confirm in the dialog after consent. The SDK then uses `sdk.useCamera(CameraSelection.default)`.

## Architecture

```
src/pacer.js          Pure pacing engine: consent gate, calibration, lead-down curve,
                      confidence/validation pause and smooth resume. No I/O.
src/presageRunner.js  SmartSpectra SDK session: file or camera input, telemetry off,
                      decodes 'metrics' events and emits pulse, breathing, waveforms,
                      confidence and validation status.
src/server.js         Express + WebSocket server on 127.0.0.1, serves public/, streams
                      state to the UI, handles consent/start/pause/stop/export/delete.
public/               Accessible web UI (index.html, styles.css, app.js).
scripts/              fetch_samples.sh (clip download + conversion), demo_file.js.
test/                 node:test unit and integration tests.
```

### SDK API used (`@smartspectra/node-sdk` 3.5.0)

- `new SmartSpectraSDK({ apiKey, requestedMetrics: [...breathingMetrics, ...cardioMetrics], enableTelemetry: false })`
- `sdk.useFile(videoPath, { interframeDelayMs, maxDurationMs })`, `sdk.useCamera(CameraSelection.default)`
- `sdk.start()`, `sdk.stopAsync()`, `sdk.destroy()`
- Events: `metrics (buf, timestampUs)`, `validationStatus (code, timestampUs, hint)`, `processingStatus (status)`, `error (code, message, retryable)`
- `decodeMetrics(buf)` from `@smartspectra/node-sdk/messages`
- Decoded fields: `breathing.rate[] {value, confidence, stable, timestamp}`, `breathing.upperTrace[] {value, timestamp}`, `cardio.pulseRate[] {value, confidence, stable, timestamp}`, `cardio.arterialPressureTrace[] {value, confidence, stable, timestamp}`

## Accessibility

- Full keyboard use: `Space` pause/resume, `Esc` stop, `M` audio cue, `R` reduced motion, `H` high contrast. All controls are native buttons reachable with Tab, with visible focus styles and a skip link.
- Optional gentle audio cue (Web Audio) with a different tone for inhale and exhale.
- Reduced motion follows `prefers-reduced-motion` and can be toggled; the ring and text cues still show the phase without the orb animation.
- High-contrast mode.
- ARIA live region announces phase cues and status changes; progress and confidence meters use `progressbar` / `meter` roles; canvases have text labels.

## Local API

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/state` | Current pacer and session state |
| POST | `/api/consent` | `{ "agree": true }` |
| POST | `/api/consent/withdraw` | Stop and clear in-memory readings |
| POST | `/api/session/start` | `{ "mode": "file" }` or `{ "mode": "camera", "liveCameraChosen": true }` |
| POST | `/api/session/pause` | Pause or resume |
| POST | `/api/session/stop` | Stop the session |
| POST | `/api/export` | Save the in-memory session as local JSON in `results/` |
| GET / DELETE | `/api/exports`, `/api/exports/:name` | List or delete local exports |
| WS | `/ws` | State stream; actions `consent`, `start`, `pause`, `stop` |

## Verified run

A 55-second run of the sample clip through the real SDK (summary in [`results/verified-run.json`](results/verified-run.json)):

- Pulse rate: 53 readings from 12 s on, 69.6–75.9 bpm (median 72.9), confidence 95–100%.
- Breathing rate: 18 readings from 10.9 s on, 15.3–26.8 breaths/min (median 19.5). Confidence was 0 until 33.8 s, then 34–44%.
- `breathing.upperTrace` arrives incrementally (1–3 new points per packet). `cardio.arterialPressureTrace` arrives as one ~11 s backfill, then ~6-point chunks. No chunks overlapped, but the server still drops any point that is not newer than the last one.
- `validationStatus` fires once per frame (~30/s); the server forwards only changes.

`node scripts/probe_run.js <clip> <maxDurationMs> <out.json>` repeats this check. It uses API credits.

## Tests

```bash
npm test
```

The tests cover the consent gate, calibration, the lead-down curve and clamps, low-confidence and validation pauses with smooth resume, user pause/stop, breath cues, server startup, consent enforcement over HTTP and WebSocket, export and deletion, missing-key handling, and a real protobuf round-trip through the SDK's `decodeMetrics`.

## Consent and Data Handling

- **Consent.** Nothing is processed until the user reads what is measured (breathing rate, pulse, signal quality) and clicks **I agree, continue**. The server enforces this as well: starting a session without consent is refused. Sensing can be paused or stopped at any time, and consent can be withdrawn, which stops processing and clears in-memory readings. The camera is used only if the user explicitly chooses live camera and confirms.
- **What is measured.** Breathing rate and breathing movement waveform, pulse rate and pulse waveform, and the SDK's signal quality feedback and confidence values.
- **Processing.** Frames are processed by the SmartSpectra SDK on the user's computer. Measurement requires online authentication with Presage (there is no offline mode). PaceLight's own server listens on `127.0.0.1` only. No diagnosis or medical advice is given.
- **Storage.** By default no video is recorded or stored by PaceLight. Session readings stay in local memory. An optional local export is created only when the user presses **Export session**, and is saved only on the user's device in `results/`. Nothing is uploaded to any PaceLight server.
- **Sharing.** PaceLight does not share readings with third parties and includes no analytics.
- **Retention and deletion.** Local exports can be listed and deleted from the UI (individually or all at once) at any time. PaceLight keeps nothing after exit unless the user exported it.
- **SDK telemetry.** Disabled by default (`enableTelemetry: false`). If the operator sets `ENABLE_TELEMETRY=true`, Presage may receive session summaries and device readiness diagnostics (no raw frames or measured values), as described in Presage's SDK Telemetry & Privacy documentation.
- **Optional AI services.** None are used. LLM Insights are not used.
- **Demo footage.** Pre-recorded clips from the MCD-rPPG dataset (CC BY 4.0, see [ATTRIBUTION.md](ATTRIBUTION.md)), replayed through the SDK's public file input and clearly labelled as pre-recorded, not a live measurement of the operator. Clips are not redistributed in this repository.
- **Not allowed and avoided.** No covert monitoring, and no diagnosis or treatment claims.

## License

PaceLight source code: MIT. The SmartSpectra SDK is subject to Presage's license and terms. The sample clip is CC BY 4.0 (MCD-rPPG).
