# MIXR AI - one-time setup (Windows PowerShell 5.1+)
#   powershell -ExecutionPolicy Bypass -File scripts\setup.ps1           # core app
#   powershell -ExecutionPolicy Bypass -File scripts\setup.ps1 -Stems    # + Demucs AI stem separation (~1 GB)
param([switch]$Stems)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

function Find-Python {
  # librosa/numba and torch need CPython 3.10 - 3.12
  foreach ($v in '3.12', '3.11', '3.10') {
    try { $p = & py "-$v" -c "import sys; print(sys.executable)" 2>$null; if ($LASTEXITCODE -eq 0 -and $p) { return $p.Trim() } } catch {}
  }
  try {
    $list = & py -0p 2>$null
    foreach ($line in $list) { if ($line -match '3\.1[0-2].*?\s+(\S+python\.exe)') { return $Matches[1] } }
  } catch {}
  foreach ($c in 'python', 'python3') {
    try { $ver = & $c -c "import sys; print('%d.%d' % sys.version_info[:2])" 2>$null; if ($ver -in '3.10', '3.11', '3.12') { return (& $c -c "import sys; print(sys.executable)").Trim() } } catch {}
  }
  return $null
}

Write-Host "== MIXR AI setup ==" -ForegroundColor Magenta
$py = Find-Python
if (-not $py) {
  Write-Host "Python 3.10, 3.11 or 3.12 is required (3.13+ is not yet supported by numba/torch)." -ForegroundColor Red
  Write-Host "Install it with:  winget install Python.Python.3.12   then run this script again."
  exit 1
}
Write-Host "Using Python: $py"
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Write-Host "Node.js 18+ is required:  winget install OpenJS.NodeJS.LTS" -ForegroundColor Red; exit 1
}

Write-Host "`n[1/4] Creating backend virtual environment" -ForegroundColor Cyan
if (-not (Test-Path backend\.venv\Scripts\python.exe)) { & $py -m venv backend\.venv }
$vpy = Join-Path $root 'backend\.venv\Scripts\python.exe'
& $vpy -m pip install --upgrade pip --quiet

Write-Host "[2/4] Installing analysis backend (FastAPI, librosa, numpy, scipy)" -ForegroundColor Cyan
& $vpy -m pip install -r backend\requirements.txt
if ($LASTEXITCODE -ne 0) { throw "pip install failed" }

if ($Stems) {
  $longPaths = (Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\FileSystem' -ErrorAction SilentlyContinue).LongPathsEnabled
  if ($root.Length -gt 60 -and $longPaths -ne 1) {
    Write-Host "Warning: this folder path is $($root.Length) characters long. PyTorch's DLLs can exceed Windows' 260-character" -ForegroundColor Yellow
    Write-Host "path limit from here (WinError 206). Move MIXR AI to a short path such as C:\mixr-ai, or enable Windows long paths." -ForegroundColor Yellow
  }
  Write-Host "[2b] Installing Demucs + PyTorch (CPU). This downloads ~1 GB." -ForegroundColor Cyan
  & $vpy -m pip install -r backend\requirements-stems.txt --extra-index-url https://download.pytorch.org/whl/cpu
  if ($LASTEXITCODE -ne 0) { Write-Host "Demucs install failed - MIXR will use the DSP stem fallback." -ForegroundColor Yellow }
}

Write-Host "[3/4] Installing frontend packages" -ForegroundColor Cyan
Push-Location frontend
npm install --no-fund --no-audit
if ($LASTEXITCODE -ne 0) { Pop-Location; throw "npm install failed" }
Write-Host "[4/4] Building the interface" -ForegroundColor Cyan
npm run build
if ($LASTEXITCODE -ne 0) { Pop-Location; throw "frontend build failed" }
Pop-Location

Write-Host "`nSetup complete. Start MIXR AI with:  scripts\start.bat" -ForegroundColor Green
