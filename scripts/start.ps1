# Starts MIXR AI on http://127.0.0.1:8765 (backend serves the built interface) and opens the browser.
param([int]$Port = 8765, [switch]$NoBrowser)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$vpy = Join-Path $root 'backend\.venv\Scripts\python.exe'
if (-not (Test-Path $vpy)) { Write-Host "Run scripts\setup.ps1 first." -ForegroundColor Red; exit 1 }
if (-not (Test-Path (Join-Path $root 'frontend\dist\index.html'))) {
  Push-Location (Join-Path $root 'frontend'); npm run build; Pop-Location
}
Write-Host "MIXR AI -> http://127.0.0.1:$Port   (Ctrl+C to stop)" -ForegroundColor Magenta
if (-not $NoBrowser) { Start-Job -ScriptBlock { param($u) Start-Sleep 2; Start-Process $u } -ArgumentList "http://127.0.0.1:$Port" | Out-Null }
& $vpy -m uvicorn mixr.main:app --app-dir (Join-Path $root 'backend') --host 127.0.0.1 --port $Port
