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
4. **Repairs first.** If the admin has queued paragraph repairs for published audio (for example garbled "II." / "III." section headings), the worker claims one sermon at a time, re-reads only those paragraphs, keeps a take only when Whisper hears the expected words with no stutter or loop, and uploads the spliced MP3. CPU workers are welcome: a lease renews automatically while a slow machine is still working, and a sermon another worker is repairing is never touched.
5. When no repairs are waiting, it renders two unrendered sermons in random order (`--shuffle`), skipping anything another worker is already rendering. It uploads finished MP3 and JSON pairs directly to `https://spurgeon.faithcentral.app` and cleans up temporary WAVs (`--clean-work`). Then it checks for repairs again.
6. Press `Ctrl+C` anytime to stop; re-running resumes right where you left off.

### Choosing what a worker does
Set `SPURGEON_WORKER_MODE` before running the join command:
- `auto` (default): repairs first, then new sermons, repeating.
- `patch`: only paragraph repairs; waits when the queue is empty.
- `narrate`: only new sermons (the old behaviour).

`SPURGEON_NARRATE_BATCH` (default `2`) sets how many new sermons are rendered between repair checks.

Repairs from community tokens are checked on the server before they go live: the sermon must still be leased to that worker, the paragraph list must be unchanged, the length must stay close to the original, and a backup of the previous audio is taken. Each repaired manifest records which worker produced it (`lastPatch`).

## For the Admin: Creating a One-Time Join Code
Run this on `node6.lunes.host` to generate a single-use 48-char join code (expires in 15 minutes):
```bash
VOL=/var/lib/pterodactyl/volumes/e84531bd-7266-4075-a2b6-894a7992147c
N=$(openssl rand -hex 24)
touch "$VOL/.work/enroll-$N" && chown 999:987 "$VOL/.work/enroll-$N"
echo "$N"
```
