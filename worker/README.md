# Spurgeon's Sermons — Standalone Narration Worker

Anyone can help render sermons for [spurgeon.faithcentral.app](https://spurgeon.faithcentral.app) on Windows or Linux without admin rights or RMM.

## Requirements
- **GPU (recommended):** NVIDIA GPU with **6+ GiB VRAM** (uses CUDA `bfloat16`/`float16`, much faster than CPU), **or**
- **CPU:** **10+ GiB RAM** (uses half your CPU threads at low priority so your PC stays responsive).
- A **worker token** or **15-minute one-time join code** from the site administrator.

## Quick Start

### Windows (PowerShell — no admin needed)
Run this in PowerShell (or download and double-click `SpurgeonWorker.bat`):
```powershell
irm https://raw.githubusercontent.com/DWAA1660/spurgeon-sermons/main/worker/join.ps1 | iex
```

### Linux (Bash — no root needed)
```bash
curl -LsSf https://raw.githubusercontent.com/DWAA1660/spurgeon-sermons/main/worker/join.sh | bash
```

## What It Does
1. Detects your GPU (CUDA) or CPU/RAM automatically.
2. Saves your token locally (`.env` inside `%LOCALAPPDATA%\SpurgeonWorker` on Windows or `~/.local/share/spurgeon-worker` on Linux) so you only enter it once.
3. Installs an isolated Python 3.12 + PyTorch + Qwen3-TTS environment without modifying your system Python.
4. Picks unrendered sermons in random order (`--shuffle`), skips anything another worker is already rendering, uploads finished MP3+JSON pairs directly to `https://spurgeon.faithcentral.app`, and cleans up temporary WAVs (`--clean-work`).
5. Press `Ctrl+C` anytime to stop; re-running resumes right where you left off.

## For the Admin: Creating a One-Time Join Code
Run this on `node6.lunes.host` to generate a single-use 48-char join code (expires in 15 minutes):
```bash
VOL=/var/lib/pterodactyl/volumes/e84531bd-7266-4075-a2b6-894a7992147c
N=$(openssl rand -hex 24)
touch "$VOL/.work/enroll-$N" && chown 999:987 "$VOL/.work/enroll-$N"
echo "$N"
```
