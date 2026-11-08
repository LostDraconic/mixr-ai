# Builds the Windows desktop installer:  desktop\dist\MIXR-AI-Setup-<version>.exe
# Prerequisite: scripts\setup.ps1 has been run once.
#   powershell -ExecutionPolicy Bypass -File scripts\build-exe.ps1
#   powershell -ExecutionPolicy Bypass -File scripts\build-exe.ps1 -Portable   # single portable .exe instead
param([switch]$Portable)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$vpy = Join-Path $root 'backend\.venv\Scripts\python.exe'
if (-not (Test-Path $vpy)) { Write-Host "Run scripts\setup.ps1 first." -ForegroundColor Red; exit 1 }

Write-Host "[1/4] Building the interface" -ForegroundColor Cyan
Push-Location (Join-Path $root 'frontend'); npm run build; if ($LASTEXITCODE) { throw 'frontend build failed' }; Pop-Location

Write-Host "[2/4] Freezing the analysis engine (PyInstaller)" -ForegroundColor Cyan
& $vpy -m pip install --quiet "pyinstaller>=6.10"
Push-Location (Join-Path $root 'backend')
& $vpy -m PyInstaller --noconfirm --log-level WARN mixr-backend.spec
if ($LASTEXITCODE) { Pop-Location; throw 'PyInstaller failed' }
Pop-Location

Write-Host "[3/4] Preparing Electron" -ForegroundColor Cyan
Push-Location (Join-Path $root 'desktop')
if (-not (Test-Path node_modules\electron)) { npm install --no-fund --no-audit; if ($LASTEXITCODE) { Pop-Location; throw 'npm install failed' } }
& (Join-Path $root 'backend\.venv\Scripts\python.exe') make_icon.py | Out-Null
# electron-builder's code-signing tool archive contains macOS symlinks that Windows refuses to create
# without Developer Mode. Pre-extract it (skipping those two Mac-only files) where electron-builder looks.
$cache = Join-Path $env:LOCALAPPDATA 'electron-builder\Cache\winCodeSign'
$want = Join-Path $cache 'winCodeSign-2.6.0'
if (-not (Test-Path (Join-Path $want 'rcedit-x64.exe'))) {
  New-Item -ItemType Directory -Force $cache | Out-Null
  $arc = Join-Path $cache 'winCodeSign-2.6.0.7z'
  Invoke-WebRequest 'https://github.com/electron-userland/electron-builder-binaries/releases/download/winCodeSign-2.6.0/winCodeSign-2.6.0.7z' -OutFile $arc -UseBasicParsing
  & .\node_modules\7zip-bin\win\x64\7za.exe x -bd -y $arc "-o$want" | Out-Null   # exit code 2 = the skipped symlinks
  Remove-Item $arc -Force
}

Write-Host "[4/4] Packaging the installer" -ForegroundColor Cyan
$env:CSC_IDENTITY_AUTO_DISCOVERY = 'false'
if ($Portable) { npx electron-builder --win portable --x64 } else { npx electron-builder --win nsis --x64 }
if ($LASTEXITCODE) { Pop-Location; throw 'electron-builder failed' }
Pop-Location
Get-ChildItem (Join-Path $root 'desktop\dist') -Filter *.exe | ForEach-Object { Write-Host "Built: $($_.FullName)  ($([math]::Round($_.Length/1MB)) MB)" -ForegroundColor Green }
