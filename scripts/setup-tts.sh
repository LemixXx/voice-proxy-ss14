#!/usr/bin/env bash
# Downloads the local Piper TTS binary (Linux x64) and a Russian voice model into voice-proxy/tts/.
# Usage: scripts/setup-tts.sh [irina|ruslan|dmitri] [low|medium]
set -euo pipefail

VOICE="${1:-irina}"
QUALITY="${2:-medium}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)/tts"
PIPER_DIR="$ROOT/piper"
VOICES_DIR="$ROOT/voices"
mkdir -p "$PIPER_DIR" "$VOICES_DIR" "$ROOT/cache"

# --- Piper binary (MIT, rhasspy/piper) ---
if [ ! -x "$PIPER_DIR/piper" ]; then
  echo "Downloading Piper..."
  curl -L --fail -o "$ROOT/piper.tar.gz" \
    "https://github.com/rhasspy/piper/releases/download/2023.11.14-2/piper_linux_x86_64.tar.gz"
  mkdir -p "$ROOT/piper-extract"
  tar -xzf "$ROOT/piper.tar.gz" -C "$ROOT/piper-extract"
  # The archive contains a top-level "piper" folder holding the binary + espeak-ng-data.
  INNER="$(find "$ROOT/piper-extract" -name piper -type f | head -n1)"
  [ -n "$INNER" ] || { echo "piper binary not found in archive" >&2; exit 1; }
  cp -r "$(dirname "$INNER")"/. "$PIPER_DIR"/
  chmod +x "$PIPER_DIR/piper"
  rm -rf "$ROOT/piper.tar.gz" "$ROOT/piper-extract"
  echo "Piper installed to $PIPER_DIR"
else
  echo "Piper already present, skipping."
fi

# --- Russian voice model (rhasspy/piper-voices) ---
MODEL="ru_RU-${VOICE}-${QUALITY}.onnx"
if [ ! -f "$VOICES_DIR/$MODEL" ]; then
  BASE="https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0/ru/ru_RU/${VOICE}/${QUALITY}/${MODEL}"
  echo "Downloading voice $MODEL..."
  curl -L --fail -o "$VOICES_DIR/$MODEL" "$BASE"
  curl -L --fail -o "$VOICES_DIR/$MODEL.json" "$BASE.json"
  echo "Voice installed to $VOICES_DIR/$MODEL"
else
  echo "Voice $MODEL already present, skipping."
fi

if [ ! -f "$ROOT/SOURCES.md" ]; then
  cat > "$ROOT/SOURCES.md" <<EOF
# Local TTS assets — sources and licences

- **Piper** binary (Linux, release 2023.11.14-2): https://github.com/rhasspy/piper/releases/tag/2023.11.14-2
  Piper is MIT-licensed (see the LICENSE file in that repository).
- **Russian voice model** \`$MODEL\`: downloaded from the \`rhasspy/piper-voices\` dataset on Hugging Face
  (https://huggingface.co/rhasspy/piper-voices , path ru/ru_RU/$VOICE/$QUALITY/). Voice licences are
  voice-specific — see the dataset card in that repository.
- Install/refresh with \`scripts/setup-tts.sh\` (Linux) or \`scripts/setup-tts.ps1\` (Windows).
EOF
fi

echo ""
echo "TTS assets ready under $ROOT"
echo "Verify: GET /api/v1/tts/status"
echo "Optional env: Tts__Enabled=true (default), Tts__PiperPath, Tts__ModelPath, Tts__DefaultVoice=ru"
