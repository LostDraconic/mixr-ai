#!/usr/bin/env bash
# Build the native macOS installer: desktop/dist/MIXR-AI-<version>-mac-<arch>.dmg.
set -euo pipefail

if [[ "$(uname -s)" != Darwin ]]; then
  echo "Build the DMG on macOS with native Python 3.12 and Node.js." >&2
  exit 1
fi

root="$(cd "$(dirname "$0")/.." && pwd)"
arch="$(uname -m)"
if [[ "$arch" == x86_64 ]]; then
  electron_arch=x64
else
  electron_arch="$arch"
fi
if [[ "$(node -p 'process.arch')" != "$electron_arch" || "$(python3.12 -c 'import platform; print(platform.machine())')" != "$arch" ]]; then
  echo "Node.js and Python 3.12 must match the build machine ($arch)." >&2
  exit 1
fi

echo "[1/3] Building the interface"
cd "$root/frontend"
npm ci --no-fund --no-audit
npm run build

echo "[2/3] Freezing the analysis engine"
cd "$root/backend"
python3.12 -m venv .venv
.venv/bin/python -m pip install --only-binary=:all: -r requirements.txt "pyinstaller>=6.10,<7"
.venv/bin/python -m PyInstaller --noconfirm --log-level WARN mixr-backend.spec

echo "[3/3] Packaging the DMG"
cd "$root/desktop"
npm ci --no-fund --no-audit
npm run dist:mac -- "--$electron_arch"
