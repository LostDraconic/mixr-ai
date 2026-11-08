# Runs every automated test: backend (pytest), DSP/brain unit tests (vitest), and real-browser audio tests (Playwright).
#   scripts\test.ps1            # all
#   scripts\test.ps1 -SkipE2E   # no browser
param([switch]$SkipE2E)
$root = Split-Path -Parent $PSScriptRoot
$vpy = Join-Path $root 'backend\.venv\Scripts\python.exe'
$fail = 0
Write-Host "== Backend: analysis accuracy, API, caching, stems ==" -ForegroundColor Cyan
Push-Location (Join-Path $root 'backend'); & $vpy -m pytest -q -p no:warnings; if ($LASTEXITCODE) { $fail++ }; Pop-Location
Write-Host "== Frontend: DSP core, limiter, planner, setlist ==" -ForegroundColor Cyan
Push-Location (Join-Path $root 'frontend'); npx vitest run; if ($LASTEXITCODE) { $fail++ }
if (-not $SkipE2E) {
  Write-Host "== Browser: real audio engine renders + live Auto DJ ==" -ForegroundColor Cyan
  npm run build | Out-Null
  npx playwright test; if ($LASTEXITCODE) { $fail++ }
}
Pop-Location
if ($fail) { Write-Host "$fail suite(s) failed" -ForegroundColor Red; exit 1 } else { Write-Host "All tests passed" -ForegroundColor Green }
