#!/bin/sh
set -e

npm ci --omit=dev

if command -v python3 >/dev/null 2>&1; then
  if ! python3 -c "import faster_whisper" >/dev/null 2>&1 && ! .venv/bin/python -c "import faster_whisper" >/dev/null 2>&1; then
    echo "Setting up Whisper verification environment..."
    (python3 -m venv .venv && .venv/bin/pip install --no-cache-dir -q faster-whisper numpy imageio-ffmpeg) \
      || python3 -m pip install --no-cache-dir -q --break-system-packages faster-whisper numpy imageio-ffmpeg \
      || echo "WARNING: faster-whisper setup failed; Tier 1 checks still work."
  fi
fi

export HOST="${HOST:-0.0.0.0}"
export PORT="${SERVER_PORT:-${PORT:-4175}}"
export SPURGEON_ORIGIN="${SPURGEON_ORIGIN:-https://spurgeon.faithcentral.app}"
exec node server.mjs
