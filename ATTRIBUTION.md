# Attribution

## MCD-rPPG sample clip

The demo uses a pre-recorded facial video from the **MCD-rPPG (Multi-Camera Dataset for Remote Photoplethysmography)** dataset, licensed under **Creative Commons Attribution 4.0 International (CC BY 4.0)**.

- Dataset: `kyegorov/mcd_rppg` — https://huggingface.co/datasets/kyegorov/mcd_rppg
- License: CC BY 4.0 — https://creativecommons.org/licenses/by/4.0/
- File used: `video/1020_FullHDwebcam_before.avi` (front-facing Full HD webcam recording, "before" condition)
- Paper: Egorov, K.; Botman, S.; Blinov, P.; Zubkova, G.; Ivaschenko, A.; Kolsanov, A.; Savchenko, A. *Gaze into the Heart: A Multi-View Video Dataset for rPPG and Health Biomarkers Estimation.* Proceedings of the 33rd ACM International Conference on Multimedia (MM '25), 2025. DOI: https://doi.org/10.1145/3746027.3758255 (arXiv:2508.17924)

**Changes made:** the source `.avi` was trimmed to the first 90 seconds, cropped to a 400×300 region around the seated person (face and upper chest; `crop=400:300:40:180`) and scaled back to 640×480, then encoded as H.264 MP4 with ffmpeg. The crop is needed because on the full frame the SDK's framing check reports `kChestNotVisible` and produces no readings. No other changes.

The clip is **not** included in this repository. `scripts/fetch_samples.sh` downloads it from Hugging Face.

When the demo runs in file-replay mode, the UI shows:

> Pre-recorded CC BY 4.0 clip (MCD-rPPG), replayed in real time — not a live measurement of the operator

The dataset card lists identification / re-identification and biometric recognition / surveillance as out-of-scope uses. PaceLight uses the clip only to demonstrate pulse and breathing signal pacing, with attribution.

## SmartSpectra SDK

`@smartspectra/node-sdk` is provided by Presage Technologies, Inc. under its proprietary license and terms of service. It is installed from npm and not redistributed here.
