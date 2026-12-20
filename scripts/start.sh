#!/bin/sh
set -e

npm ci --omit=dev
if [ -f node_modules/ffmpeg-static/install.js ] && [ ! -x node_modules/ffmpeg-static/ffmpeg ]; then
  node node_modules/ffmpeg-static/install.js || echo "WARNING: ffmpeg-static install skipped"
fi

if ! python3 -c "import faster_whisper" >/dev/null 2>&1 && ! .venv/bin/python -c "import faster_whisper" >/dev/null 2>&1; then
  echo "Setting up Whisper verification environment..."
  rm -rf .venv
  UV_BIN="$PWD/.work/bin/uv"
  if [ ! -x "$UV_BIN" ] && command -v uv >/dev/null 2>&1; then
    UV_BIN="$(command -v uv)"
  fi
  if [ ! -x "$UV_BIN" ] && command -v curl >/dev/null 2>&1; then
    mkdir -p "$PWD/.work/bin"
    curl -LsSf https://astral.sh/uv/install.sh | env UV_INSTALL_DIR="$PWD/.work/bin" UV_NO_MODIFY_PATH=1 sh || true
  fi
  if [ -x "$UV_BIN" ]; then
    export UV_CACHE_DIR="$PWD/.work/uv-cache"
    export UV_PYTHON_INSTALL_DIR="$PWD/.work/uv-python"
    export UV_LINK_MODE=copy
    "$UV_BIN" venv --python 3.12 .venv \
      && "$UV_BIN" pip install --python .venv/bin/python --no-cache faster-whisper numpy imageio-ffmpeg \
      || echo "WARNING: uv Whisper setup failed; Tier 1 checks still work."
  elif command -v python3 >/dev/null 2>&1; then
    (python3 -m venv .venv && .venv/bin/pip install --no-cache-dir -q faster-whisper numpy imageio-ffmpeg) \
      || echo "WARNING: faster-whisper setup failed (no uv/ensurepip); Tier 1 checks still work."
  else
    echo "WARNING: neither uv nor python3 found; Tier 1 checks still work."
  fi
fi

export HOST="${HOST:-0.0.0.0}"
export PORT="${SERVER_PORT:-${PORT:-4175}}"
export SPURGEON_ORIGIN="${SPURGEON_ORIGIN:-https://spurgeon.faithcentral.app}"
exec node server.mjs
