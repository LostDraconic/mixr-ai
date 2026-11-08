# Development: backend with auto-reload in a second window + Vite dev server (hot reload) on :5173
$root = Split-Path -Parent $PSScriptRoot
$vpy = Join-Path $root 'backend\.venv\Scripts\python.exe'
Start-Process powershell -ArgumentList '-NoExit', '-Command', "& '$vpy' -m uvicorn mixr.main:app --app-dir '$root\backend' --host 127.0.0.1 --port 8765 --reload --reload-dir '$root\backend\mixr'"
Set-Location (Join-Path $root 'frontend')
Write-Host "Open http://localhost:5173" -ForegroundColor Magenta
npm run dev
