#!/usr/bin/env bash
# Downloads one MCD-rPPG clip (CC BY 4.0, kyegorov/mcd_rppg on Hugging Face)
# and converts it to H.264 MP4 for the SmartSpectra file input.
# The source frame shows a lot of wall above the person, and the SDK's framing
# check (kChestNotVisible) rejects it for breathing. We crop a 400x300 region
# around the seated person (face + upper chest) and scale it back to 640x480.
# Usage: scripts/fetch_samples.sh [subject_id]   (default 1020; crop tuned for 1020)
set -euo pipefail
cd "$(dirname "$0")/.."
ID="${1:-1020}"
CROP="${CROP:-crop=400:300:40:180,scale=640:480}"
mkdir -p samples
SRC="samples/${ID}_FullHDwebcam_before.avi"
OUT="samples/${ID}_FullHDwebcam_before_90s.mp4"
URL="https://huggingface.co/datasets/kyegorov/mcd_rppg/resolve/main/video/${ID}_FullHDwebcam_before.avi"
command -v ffmpeg >/dev/null || { echo "ffmpeg is required" >&2; exit 1; }
if [ ! -f "$SRC" ]; then
  echo "Downloading $URL"
  curl -fL --retry 3 -o "$SRC" "$URL"
fi
ffmpeg -y -v error -i "$SRC" -t 90 -vf "$CROP" -an -c:v libx264 -pix_fmt yuv420p -movflags +faststart "$OUT"
echo "Ready: $OUT"
echo "Attribution: MCD-rPPG dataset (kyegorov/mcd_rppg), CC BY 4.0 — see ATTRIBUTION.md"
