#!/usr/bin/env bash
# Standalone Spurgeon's Sermons Qwen narration worker for Linux (no root required).
# One-liner:
#   curl -LsSf https://raw.githubusercontent.com/DWAA1660/spurgeon-sermons/main/worker/join.sh | bash
set -euo pipefail

SERVER="${SPURGEON_SERVER:-https://spurgeon.faithcentral.app}"
SERVER="${SERVER%/}"
BASE="${SPURGEON_WORKER_DIR:-$HOME/.local/share/spurgeon-worker}"
ENV_FILE="$BASE/.env"

mkdir -p "$BASE/bin" "$BASE/python" "$BASE/uv-cache" "$BASE/hf-cache" "$BASE/work" "$BASE/library"

echo ""
echo "Spurgeon's Sermons — Volunteer Narration Worker"
echo "Install folder: $BASE"
echo ""

# 1. Hardware detection
LOGICAL=$(nproc 2>/dev/null || echo 4)
RAM_GB=$(awk '/MemTotal/ {printf "%.1f", $2/1024/1024}' /proc/meminfo 2>/dev/null || echo "0")
VRAM_MB=0
GPU_NAME=""
if command -v nvidia-smi >/dev/null 2>&1; then
  GPU_LINE=$(nvidia-smi --query-gpu=name,memory.total --format=csv,noheader,nounits 2>/dev/null | head -n 1 || true)
  if [[ "$GPU_LINE" =~ ^(.+),[[:space:]]*([0-9]+)$ ]]; then
    GPU_NAME="${BASH_REMATCH[1]}"
    VRAM_MB="${BASH_REMATCH[2]}"
  fi
fi

USE_CUDA=0
BATCH_SIZE=1
if [ "$VRAM_MB" -ge 5500 ] 2>/dev/null; then
  USE_CUDA=1
  if [ "$VRAM_MB" -ge 10000 ]; then BATCH_SIZE=4; else BATCH_SIZE=2; fi
fi
THREADS=$(( LOGICAL / 2 ))
[ "$THREADS" -lt 4 ] && THREADS=4

if [ "$USE_CUDA" -eq 1 ]; then
  echo "GPU detected: $GPU_NAME (${VRAM_MB} MiB VRAM) -> CUDA mode (batch_size=$BATCH_SIZE)"
elif [ -n "$GPU_NAME" ]; then
  echo "GPU detected: $GPU_NAME (${VRAM_MB} MiB VRAM, < 5.5 GiB needed for 1.7B model) -> CPU mode ($THREADS threads)"
else
  echo "No NVIDIA GPU detected -> CPU mode ($THREADS of $LOGICAL threads, ${RAM_GB} GiB RAM)"
fi

if [ "$USE_CUDA" -eq 0 ] && awk "BEGIN {exit !($RAM_GB < 10)}"; then
  echo "Warning: CPU mode requires ~8+ GiB free RAM (this system has ${RAM_GB} GiB total)."
  read -r -p "Continue anyway? [y/N] " CONT </dev/tty
  [[ "$CONT" =~ ^([yY]|[yY][eE][sS])$ ]] || exit 0
fi

# 2. Authenticate (once) into chmod 600 .env
if [ ! -f "$ENV_FILE" ]; then
  SECRET="${SPURGEON_WORKER_TOKEN:-}"
  NONCE="${SPURGEON_JOIN_CODE:-}"
  if [ -z "$SECRET" ] && [ -z "$NONCE" ]; then
    read -r -p "Enter your Spurgeon worker token or one-time join code: " INPUT_VAL </dev/tty
    INPUT_VAL=$(echo "$INPUT_VAL" | xargs)
    [ -n "$INPUT_VAL" ] || { echo "A worker token or join code is required."; exit 1; }
    if [[ "$INPUT_VAL" =~ ^[a-f0-9]{48}$ ]]; then NONCE="$INPUT_VAL"; else SECRET="$INPUT_VAL"; fi
  fi
  if [ -n "$NONCE" ]; then
    RESP=$(curl -sSf -X POST -H 'Content-Type: application/json' -d "{\"nonce\":\"$NONCE\"}" "$SERVER/api/worker/enroll")
    SECRET=$(python3 -c 'import sys,json; print(json.load(sys.stdin)["token"])' <<<"$RESP" 2>/dev/null || echo "$RESP" | sed -n 's/.*"token":"\([^"]*\)".*/\1/p')
    [ -n "$SECRET" ] || { echo "Join code invalid or expired."; exit 1; }
  fi
  printf 'SPURGEON_WORKER_TOKEN=%s\n' "$SECRET" > "$ENV_FILE"
  chmod 600 "$ENV_FILE"
  unset SECRET
  echo "Saved credentials to $ENV_FILE."
fi

DEFAULT_NAME=$(hostname -s 2>/dev/null || hostname)
if [ -n "${SPURGEON_WORKER_NAME:-}" ]; then
  WORKER_NAME="$SPURGEON_WORKER_NAME"
else
  read -r -p "Worker display name [$DEFAULT_NAME]: " CHOSEN </dev/tty
  WORKER_NAME="${CHOSEN:-$DEFAULT_NAME}"
fi

# 3. Download/update repo
echo "Downloading latest worker script..."
if command -v git >/dev/null 2>&1; then
  if [ -d "$BASE/app/.git" ]; then
    git -C "$BASE/app" pull --ff-only origin main
  else
    rm -rf "$BASE/app"
    git clone --depth 1 https://github.com/DWAA1660/spurgeon-sermons.git "$BASE/app"
  fi
else
  curl -LsSf https://github.com/DWAA1660/spurgeon-sermons/archive/refs/heads/main.tar.gz -o "$BASE/repo.tar.gz"
  rm -rf "$BASE/app" "$BASE/extract"
  mkdir -p "$BASE/extract"
  tar -xzf "$BASE/repo.tar.gz" -C "$BASE/extract"
  mv "$BASE/extract/spurgeon-sermons-main" "$BASE/app"
  rm -rf "$BASE/extract" "$BASE/repo.tar.gz"
fi

# 4. Install standalone uv + Python 3.12 + PyTorch + Qwen3-TTS (isolated in $BASE)
if [ ! -x "$BASE/bin/uv" ]; then
  echo "Installing uv package manager..."
  curl -LsSf https://github.com/astral-sh/uv/releases/latest/download/uv-x86_64-unknown-linux-gnu.tar.gz | tar -xz --strip-components=1 -C "$BASE/bin"
fi

export UV_PYTHON_INSTALL_DIR="$BASE/python"
export UV_CACHE_DIR="$BASE/uv-cache"
export HF_HOME="$BASE/hf-cache"
export PYTHONUNBUFFERED=1
export OMP_NUM_THREADS="$THREADS"
export MKL_NUM_THREADS="$THREADS"
unset PYTORCH_CUDA_ALLOC_CONF

PY="$BASE/.venv/bin/python"
if [ ! -x "$PY" ]; then
  echo "Installing isolated Python 3.12 + PyTorch + Qwen3-TTS (first run takes a few minutes)..."
  "$BASE/bin/uv" python install 3.12
  "$BASE/bin/uv" venv "$BASE/.venv" --python 3.12 --clear
  if [ "$USE_CUDA" -eq 1 ]; then
    "$BASE/bin/uv" pip install --python "$PY" --index-url https://download.pytorch.org/whl/cu128 torch torchaudio
    "$BASE/bin/uv" pip install --python "$PY" -r "$BASE/app/requirements-audio.txt" faster-qwen3-tts==0.3.2
  else
    "$BASE/bin/uv" pip install --python "$PY" --index-url https://download.pytorch.org/whl/cpu torch torchaudio
    "$BASE/bin/uv" pip install --python "$PY" -r "$BASE/app/requirements-audio.txt"
  fi
elif [ "$USE_CUDA" -eq 1 ]; then
  NEEDS_CU128=$("$PY" -c "import torch; print('1' if (torch.cuda.is_available() and torch.cuda.get_device_capability(0)[0] >= 12 and '+cu124' in torch.__version__) else '0')" 2>/dev/null || echo 0)
  if [ "$NEEDS_CU128" = "1" ]; then
    echo "Upgrading PyTorch to CUDA 12.8 for RTX 50-series (sm_120) GPU..."
    "$BASE/bin/uv" pip install --python "$PY" --upgrade --index-url https://download.pytorch.org/whl/cu128 torch torchaudio
  fi
  HAS_FASTER032=$("$PY" -c "import importlib.metadata as m; print('1' if m.version('faster-qwen3-tts') == '0.3.2' else '0')" 2>/dev/null || echo 0)
  if [ "$HAS_FASTER032" != "1" ]; then
    echo "Installing faster-qwen3-tts==0.3.2 (CUDA Graphs speedup)..."
    "$BASE/bin/uv" pip uninstall --python "$PY" qwen-tts-hf >/dev/null 2>&1 || true
    "$BASE/bin/uv" pip install --python "$PY" -r "$BASE/app/requirements-audio.txt" faster-qwen3-tts==0.3.2 || true
  fi
fi

# Older installs predate the transcript gate used by paragraph repairs.
if ! "$PY" -c "import faster_whisper" >/dev/null 2>&1; then
  echo "Installing faster-whisper (checks each repaired paragraph)..."
  "$BASE/bin/uv" pip install --python "$PY" "faster-whisper>=1.2,<2" || true
fi

# SPURGEON_WORKER_MODE: auto (default) repairs queued paragraphs first, then renders a few
# new sermons, and repeats; "patch" only repairs; "narrate" only renders new sermons.
MODE="${SPURGEON_WORKER_MODE:-auto}"
NARRATE_BATCH="${SPURGEON_NARRATE_BATCH:-2}"

echo ""
echo "Starting worker '$WORKER_NAME' -> $SERVER in $MODE mode (press Ctrl+C anytime to stop safely)"
EXTRA_ARGS=()
if [ "$USE_CUDA" -eq 0 ]; then
  EXTRA_ARGS=(--device cpu --cpu-threads "$THREADS")
fi

run_patcher() {
  nice -n 15 "$PY" -u "$BASE/app/scripts/patch_paragraphs.py" \
    --server "$SERVER" \
    --env-file "$ENV_FILE" \
    --work-dir "$BASE/patch-work" \
    --worker-name "$WORKER_NAME" \
    --poll-seconds 20 \
    "$@" \
    "${EXTRA_ARGS[@]}"
}

run_narrator() {
  nice -n 15 "$PY" -u "$BASE/app/scripts/narrate.py" \
    --all --shuffle --stream-drafts --clean-work \
    --batch-size "$BATCH_SIZE" \
    --server "$SERVER" \
    --env-file "$ENV_FILE" \
    --library-dir "$BASE/library" \
    --work-dir "$BASE/work" \
    --worker-name "$WORKER_NAME" \
    "$@" \
    "${EXTRA_ARGS[@]}"
}

trap 'echo; echo "Worker stopped."; exit 0' INT TERM

case "$MODE" in
  patch)
    run_patcher
    ;;
  narrate)
    run_narrator
    ;;
  *)
    while true; do
      # Repairs to published audio come first; the patcher exits after 2 idle minutes.
      run_patcher --exit-when-idle 120 || echo "Paragraph repair stopped with an error; continuing."
      run_narrator --limit "$NARRATE_BATCH" || echo "Narration stopped with an error; continuing."
      sleep 30
    done
    ;;
esac
