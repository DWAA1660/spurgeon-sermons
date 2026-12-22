# Translate Spurgeon's sermons on this computer's processor, or with Google's free Gemma service.
#
#   powershell -NoProfile -Command "& ([scriptblock]::Create((irm __SITE__/translate.ps1))) -Code nw_..."
#
# For a signed-in person it works in the open window until Ctrl+C. Run as SYSTEM, or with -Background as an
# administrator, it installs a scheduled task named "Spurgeon Translation" that starts with the computer.
# The task runs as LOCAL SERVICE, an account with few rights, because the worker updates itself from the site.
#
#   -Anonymous           without a worker code; an administrator of the site reviews the translations
#   -Gemma               let Google's free servers do the work, with your own key from https://aistudio.google.com/apikey
#   -Languages spa,por   only these languages
#   -Folder D:\          keep the model on another disk
#   -Remove              stop and delete the background worker and its files
#
# Plain ASCII, and nothing newer than Windows PowerShell 5.1.
param([string]$Code = '', [string]$Languages = '', [string]$Folder = '', [switch]$Anonymous, [switch]$Gemma, [switch]$Background, [switch]$Remove)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
$site = '__SITE__'
$task = 'Spurgeon Translation'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$admin = ([Security.Principal.WindowsPrincipal]$identity).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if ($identity.IsSystem) { $Background = $true }
if ($Gemma -and $Background) { throw 'The Gemma worker runs in an open window only, because it does not store the Google key. Run this as a signed-in person.' }
if (($Background -or $Remove) -and -not $admin) { throw 'Open PowerShell as an administrator for this.' }
if ($Languages -notmatch '^[a-z,]*$') { throw 'Languages are codes such as spa,por.' }
if (-not $Folder) { $Folder = if ($Background -or $Remove) { $env:ProgramData } else { $HOME } }
$base = Join-Path $Folder 'spurgeon-translation'
$work = Join-Path $base 'work'

function Stop-Worker {
  if (Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue) { Stop-ScheduledTask -TaskName $task -ErrorAction Stop }
  Get-CimInstance Win32_Process |
    Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith("$base\", [StringComparison]::OrdinalIgnoreCase) } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
}

# A private Python, for computers without one and for the background task.
function Install-Python {
  $found = Get-ChildItem "$base\python\cpython-3.12.*\python.exe" -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($found) { return $found.FullName }
  Write-Host 'Installing Python for the worker.'
  $kind, $hash = if ("$env:PROCESSOR_ARCHITECTURE $env:PROCESSOR_ARCHITEW6432" -match 'ARM64') {
    'aarch64', '8499027486706f43a068b484e8ff22cc2eafe84d9207da46de848832544ff404'
  } else {
    'x86_64', '4599e5fcab7f4eb1c1524c2ead0a95f825971b5d32015cdc22477193b4b7e27f'
  }
  $zip = Join-Path $base 'uv.zip'
  Invoke-WebRequest -UseBasicParsing -Uri "https://github.com/astral-sh/uv/releases/download/0.14.0/uv-$kind-pc-windows-msvc.zip" -OutFile $zip
  if ((Get-FileHash $zip -Algorithm SHA256).Hash -ne $hash) { throw 'The Python installer arrived damaged. Run the command again.' }
  Expand-Archive -Path $zip -DestinationPath "$base\uv" -Force
  Remove-Item $zip
  $uv = (Get-ChildItem "$base\uv" -Recurse -Filter uv.exe | Select-Object -First 1).FullName
  $env:UV_PYTHON_INSTALL_DIR = "$base\python"
  $env:UV_CACHE_DIR = "$base\uv\cache"
  $env:UV_PYTHON_INSTALL_BIN = '0'
  $env:UV_PYTHON_INSTALL_REGISTRY = '0'
  & $uv python install 3.12 --quiet --no-config | Out-Null
  $found = Get-ChildItem "$base\python\cpython-3.12.*\python.exe" -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $found) { throw 'Python could not be installed.' }
  $found.FullName
}

function Find-Python {
  $ErrorActionPreference = 'Continue'
  foreach ($name in 'py', 'python3', 'python') {
    if (-not (Get-Command $name -CommandType Application -ErrorAction SilentlyContinue)) { continue }
    try { & $name -c 'import sys; sys.exit(sys.version_info < (3, 9))' 2>&1 | Out-Null } catch { continue }
    if ($LASTEXITCODE -eq 0) { return $name }
  }
}

if ($Remove) {
  Stop-Worker
  if (Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue) { Unregister-ScheduledTask -TaskName $task -Confirm:$false -ErrorAction Stop }
  if (Test-Path "$base\translate.py") { Start-Sleep -Seconds 2; Remove-Item $base -Recurse -Force }
  Write-Host 'The background worker and its files are gone.'
  return
}

if ($Anonymous) {
  # Made up here. It tells this computer's work apart from that of others and gives access to nothing else.
  $bytes = New-Object byte[] 32
  [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  $Code = 'an_' + (-join ($bytes | ForEach-Object { $_.ToString('x2') }))
}
$Code = $Code.Trim()
if (-not $Code -and -not $Background) { $Code = (Read-Host 'Paste your worker code and press Enter').Trim() }
if ($Code -notmatch '^(nw|an)_[a-f0-9]{64}$') { throw 'That is not a worker code. Get yours from the Translations page.' }
try { Invoke-RestMethod -Uri "$site/api/translation/worker" -Headers @{ Authorization = "Bearer $Code" } | Out-Null }
catch { throw "The site did not accept the worker code. Get the current one from the Translations page. ($($_.Exception.Message))" }

if (-not $Background) {
  New-Item -ItemType Directory -Force $base | Out-Null
  $python = Find-Python
  if (-not $python) { $python = Install-Python }
  Invoke-WebRequest -UseBasicParsing -Uri "$site/translate.py" -OutFile "$base\translate.py"
  $options = @("--languages=$Languages")
  $asked = $false
  if ($Gemma) {
    $options += '--gemini'
    if ($env:GEMINI_API_KEY) { Write-Host 'Using the Google key in GEMINI_API_KEY.' } else {
      Write-Host 'Get a free key at https://aistudio.google.com/apikey, in a project without billing. It stays on this computer and goes only to Google.'
      $secret = Read-Host 'Paste your Google key and press Enter (it stays hidden)' -AsSecureString
      $env:GEMINI_API_KEY = (New-Object Net.NetworkCredential('', $secret)).Password.Trim()
      $asked = $true
    }
  }
  $env:SPURGEON_CODE = $Code
  try { & $python "$base\translate.py" $options } finally {
    Remove-Item Env:SPURGEON_CODE -ErrorAction SilentlyContinue
    if ($asked) { Remove-Item Env:GEMINI_API_KEY -ErrorAction SilentlyContinue }
  }
  return
}

# Everything SYSTEM runs from this folder must be out of reach for other accounts, the worker's included.
if (Test-Path $base) {
  $owner = (Get-Acl $base).GetOwner([Security.Principal.SecurityIdentifier]).Value
  if ($owner -notin 'S-1-5-18', 'S-1-5-32-544') { throw "$base was not made by an administrator. Look at what it holds, delete it and run this again." }
  Stop-Worker
}
New-Item -ItemType Directory -Force $base | Out-Null
icacls $base /setowner '*S-1-5-32-544' /Q | Out-Null
if ($LASTEXITCODE) { throw "The owner of $base could not be set." }
icacls $base /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-19:(OI)(CI)RX' /Q | Out-Null
if ($LASTEXITCODE) { throw "The rights of $base could not be set." }
New-Item -ItemType Directory -Force $work | Out-Null
icacls $work /grant:r '*S-1-5-19:(OI)(CI)M' /Q | Out-Null
if ($LASTEXITCODE) { throw "The rights of $work could not be set." }
$python = Install-Python
Invoke-WebRequest -UseBasicParsing -Uri "$site/translate.py" -OutFile "$base\translate.py"
Set-Content -Path "$base\code.txt" -Value $Code -Encoding ASCII
$settings = @{
  TaskName = $task
  Description = "Translates Spurgeon's sermons for $site when memory is free. Log: $work\worker.log"
  Action = New-ScheduledTaskAction -Execute $python -Argument "`"$base\translate.py`" --background `"--languages=$Languages`"" -WorkingDirectory $work
  # Hourly as well, for a worker that ended or was stopped on battery. A second one is never started.
  Trigger = @((New-ScheduledTaskTrigger -AtStartup), (New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Hours 1)))
  Principal = New-ScheduledTaskPrincipal -UserId 'S-1-5-19' -LogonType ServiceAccount -RunLevel Limited
  Settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) -StartWhenAvailable -Priority 8
}
# These commands do not follow $ErrorActionPreference.
Register-ScheduledTask @settings -Force -ErrorAction Stop | Out-Null
Start-ScheduledTask -TaskName $task -ErrorAction Stop
Write-Host "Installed. The task '$task' is running now and starts with the computer."
Write-Host "Log: $work\worker.log"
