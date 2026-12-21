<#
.SYNOPSIS
  Standalone Spurgeon's Sermons Qwen narration worker for Windows (no admin required).
  One-liner:
    irm https://raw.githubusercontent.com/DWAA1660/spurgeon-sermons/main/worker/join.ps1 | iex
#>
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$Server = if ($env:SPURGEON_SERVER) { $env:SPURGEON_SERVER.TrimEnd('/') } else { 'https://spurgeon.faithcentral.app' }
$Base = if ($env:SPURGEON_WORKER_DIR) { $env:SPURGEON_WORKER_DIR } else { Join-Path $env:LOCALAPPDATA 'SpurgeonWorker' }
$EnvPath = Join-Path $Base '.env'

New-Item -ItemType Directory -Force -Path $Base, "$Base\bin", "$Base\python", "$Base\uv-cache", "$Base\hf-cache", "$Base\work", "$Base\library" | Out-Null

Write-Host ''
Write-Host "Spurgeon's Sermons - Volunteer Narration Worker" -ForegroundColor Cyan
Write-Host "Install folder: $Base"
Write-Host ''

# 1. Hardware detection
$logical = [int](Get-CimInstance Win32_ComputerSystem).NumberOfLogicalProcessors
$ramGB = [math]::Round((Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory / 1GB, 1)
$vramMB = 0
$gpuName = $null
$nvidiaSmi = Get-Command nvidia-smi -ErrorAction SilentlyContinue
if ($nvidiaSmi) {
  try {
    $line = (& nvidia-smi --query-gpu=name,memory.total --format=csv,noheader,nounits | Select-Object -First 1)
    if ($line -match '^(.+?),\s*(\d+)$') {
      $gpuName = $Matches[1].Trim()
      $vramMB = [int]$Matches[2]
    }
  } catch {}
}

$useCuda = $vramMB -ge 5500
$batchSize = if ($vramMB -ge 10000) { 4 } elseif ($useCuda) { 2 } else { 1 }
$threads = [math]::Max(4, [math]::Floor($logical * 0.5))

if ($useCuda) {
  Write-Host "GPU detected: $gpuName ($vramMB MiB VRAM) -> CUDA mode (batch_size=$batchSize)" -ForegroundColor Green
} elseif ($gpuName) {
  Write-Host "GPU detected: $gpuName ($vramMB MiB VRAM, < 5.5 GiB needed for 1.7B model) -> CPU mode ($threads threads)" -ForegroundColor Yellow
} else {
  Write-Host "No NVIDIA GPU detected -> CPU mode ($threads of $logical threads, $ramGB GiB RAM)" -ForegroundColor Yellow
}

if (-not $useCuda -and $ramGB -lt 10) {
  Write-Host "Warning: CPU mode requires ~8+ GiB free RAM (this PC has $ramGB GiB total). It may run out of memory." -ForegroundColor Red
  $cont = Read-Host 'Continue anyway? (y/N)'
  if ($cont -notmatch '^(y|yes)$') { return }
}

# 2. Authenticate (once) into locked .env
if (-not (Test-Path $EnvPath)) {
  $secret = $env:SPURGEON_WORKER_TOKEN
  $nonce = $env:SPURGEON_JOIN_CODE
  if (-not $secret -and -not $nonce) {
    $inputVal = (Read-Host 'Enter your Spurgeon worker token or one-time join code').Trim()
    if (-not $inputVal) { throw 'A worker token or join code is required.' }
    if ($inputVal -match '^[a-f0-9]{48}$') { $nonce = $inputVal } else { $secret = $inputVal }
  }
  if ($nonce) {
    $body = @{ nonce = $nonce } | ConvertTo-Json -Compress
    $resp = Invoke-RestMethod -Method Post -Uri "$Server/api/worker/enroll" -ContentType 'application/json' -Body $body -TimeoutSec 30
    if (-not $resp.token) { throw 'Join code invalid or expired.' }
    $secret = $resp.token
  }
  [IO.File]::WriteAllText($EnvPath, "SPURGEON_WORKER_TOKEN=$secret`n", [Text.UTF8Encoding]::new($false))
  $me = [Security.Principal.WindowsIdentity]::GetCurrent().Name
  & icacls $EnvPath /inheritance:r /grant:r "${me}:(F)" | Out-Null
  Write-Host 'Saved credentials to local .env.' -ForegroundColor Green
}

$workerName = if ($env:SPURGEON_WORKER_NAME) {
  $env:SPURGEON_WORKER_NAME.Trim()
} else {
  $defaultName = $env:COMPUTERNAME
  $chosen = (Read-Host "Worker display name [$defaultName]").Trim()
  if ($chosen) { $chosen } else { $defaultName }
}

# 3. Download/update repo
Write-Host 'Downloading latest worker script...'
$ZipPath = "$Base\repo.zip"
Invoke-WebRequest -Uri 'https://github.com/DWAA1660/spurgeon-sermons/archive/refs/heads/main.zip' -OutFile $ZipPath -UseBasicParsing
if (Test-Path "$Base\app") { Remove-Item -Recurse -Force "$Base\app" }
Expand-Archive -Path $ZipPath -DestinationPath "$Base\extract" -Force
Move-Item -Path "$Base\extract\spurgeon-sermons-main" -Destination "$Base\app"
Remove-Item -Recurse -Force "$Base\extract", $ZipPath

# 4. Install standalone uv + Python 3.12 + PyTorch + Qwen3-TTS (isolated in $Base)
$UvExe = "$Base\bin\uv.exe"
if (-not (Test-Path $UvExe)) {
  Write-Host 'Installing uv package manager...'
  $UvZip = "$Base\uv.zip"
  Invoke-WebRequest -Uri 'https://github.com/astral-sh/uv/releases/latest/download/uv-x86_64-pc-windows-msvc.zip' -OutFile $UvZip -UseBasicParsing
  Expand-Archive -Path $UvZip -DestinationPath "$Base\bin" -Force
  Remove-Item -Force $UvZip
}

$env:UV_PYTHON_INSTALL_DIR = "$Base\python"
$env:UV_CACHE_DIR = "$Base\uv-cache"
$env:HF_HOME = "$Base\hf-cache"
$env:PYTHONUNBUFFERED = '1'
$env:OMP_NUM_THREADS = "$threads"
$env:MKL_NUM_THREADS = "$threads"
Remove-Item Env:PYTORCH_CUDA_ALLOC_CONF -ErrorAction SilentlyContinue

$Py = "$Base\.venv\Scripts\python.exe"
if (-not (Test-Path $Py)) {
  Write-Host 'Installing isolated Python 3.12 + PyTorch + Qwen3-TTS (first run takes a few minutes)...'
  & $UvExe python install 3.12
  & $UvExe venv "$Base\.venv" --python 3.12 --clear
  if ($useCuda) {
    & $UvExe pip install --python $Py --index-url https://download.pytorch.org/whl/cu128 torch torchaudio
    & $UvExe pip install --python $Py -r "$Base\app\requirements-audio.txt" faster-qwen3-tts==0.3.2
  } else {
    & $UvExe pip install --python $Py --index-url https://download.pytorch.org/whl/cpu torch torchaudio
    & $UvExe pip install --python $Py -r "$Base\app\requirements-audio.txt"
  }
} elseif ($useCuda) {
  $needsCu128 = & $Py -c "import torch; print('1' if (torch.cuda.is_available() and torch.cuda.get_device_capability(0)[0] >= 12 and '+cu124' in torch.__version__) else '0')" 2>$null
  if ($needsCu128 -eq '1') {
    Write-Host 'Upgrading PyTorch to CUDA 12.8 for RTX 50-series (sm_120) GPU...' -ForegroundColor Cyan
    & $UvExe pip install --python $Py --upgrade --index-url https://download.pytorch.org/whl/cu128 torch torchaudio
  }
  $hasFaster032 = & $Py -c "import importlib.metadata as m; print('1' if m.version('faster-qwen3-tts') == '0.3.2' else '0')" 2>$null
  if ($hasFaster032 -ne '1') {
    Write-Host 'Installing faster-qwen3-tts==0.3.2 (CUDA Graphs speedup)...' -ForegroundColor Cyan
    try {
      & $UvExe pip uninstall --python $Py qwen-tts-hf 2>$null
      & $UvExe pip install --python $Py -r "$Base\app\requirements-audio.txt" faster-qwen3-tts==0.3.2
    } catch {}
  }
}

# Older installs predate the transcript gate used by paragraph repairs.
& $Py -c "import faster_whisper" 2>$null
if ($LASTEXITCODE -ne 0) {
  Write-Host 'Installing faster-whisper (checks each repaired paragraph)...' -ForegroundColor Cyan
  & $UvExe pip install --python $Py "faster-whisper>=1.2,<2"
}

# 5. Run worker at BelowNormal priority in this console (Ctrl+C to stop anytime)
# SPURGEON_WORKER_MODE: auto (default) repairs queued paragraphs first, then renders a few new
# sermons, and repeats; "patch" only repairs; "narrate" only renders new sermons.
$mode = if ($env:SPURGEON_WORKER_MODE) { $env:SPURGEON_WORKER_MODE } else { 'auto' }
$narrateBatch = if ($env:SPURGEON_NARRATE_BATCH) { $env:SPURGEON_NARRATE_BATCH } else { '2' }
Write-Host ''
Write-Host "Starting worker '$workerName' -> $Server in $mode mode (press Ctrl+C anytime to stop safely)" -ForegroundColor Cyan
$deviceArgs = @()
if (-not $useCuda) {
  $deviceArgs = @('--device', 'cpu', '--cpu-threads', "$threads")
}
$patchArgs = @(
  '-u', "$Base\app\scripts\patch_paragraphs.py",
  '--server', $Server,
  '--env-file', $EnvPath,
  '--work-dir', "$Base\patch-work",
  '--worker-name', $workerName,
  '--poll-seconds', '20'
) + $deviceArgs
$narrateArgs = @(
  '-u', "$Base\app\scripts\narrate.py",
  '--all', '--shuffle', '--stream-drafts', '--clean-work',
  '--batch-size', "$batchSize",
  '--server', $Server,
  '--env-file', $EnvPath,
  '--library-dir', "$Base\library",
  '--work-dir', "$Base\work",
  '--worker-name', $workerName
) + $deviceArgs

function Invoke-Worker([string[]]$argsList) {
  $proc = Start-Process -FilePath $Py -ArgumentList $argsList -WorkingDirectory "$Base\app" -NoNewWindow -PassThru
  try { $proc.PriorityClass = 'BelowNormal' } catch {}
  try {
    $proc.WaitForExit()
  } finally {
    if (-not $proc.HasExited) { $proc.Kill() }
  }
}

switch ($mode) {
  'patch' { Invoke-Worker $patchArgs }
  'narrate' { Invoke-Worker $narrateArgs }
  default {
    while ($true) {
      # Repairs to published audio come first; the patcher exits after 2 idle minutes.
      Invoke-Worker ($patchArgs + @('--exit-when-idle', '120'))
      Invoke-Worker ($narrateArgs + @('--limit', "$narrateBatch"))
      Start-Sleep -Seconds 30
    }
  }
}
