#!/usr/bin/env bash
# Verify the disk image and smoke-test an app copied from it, as a user would install it.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
version="$(node -p "require(process.argv[1]).version" "$root/desktop/package.json")"
arch="${1:?Pass arm64 or x64}"
dmg="$root/desktop/dist/MIXR-AI-$version-mac-$arch.dmg"
work="$(mktemp -d)"
mount="$work/DMG"
mounted=false
cleanup() {
  if [[ "$mounted" == true ]]; then hdiutil detach "$mount" -quiet || return; fi
  rm -rf "$work"
}
trap cleanup EXIT

hdiutil verify "$dmg" -quiet
hdiutil attach "$dmg" -readonly -nobrowse -mountpoint "$mount" -quiet
mounted=true
test "$(readlink "$mount/Applications")" = /Applications
app="$work/Applications/MIXR AI.app"
mkdir -p "$(dirname "$app")"
ditto "$mount/MIXR AI.app" "$app"
hdiutil detach "$mount" -quiet
mounted=false

codesign --verify --deep --strict "$app"
macho_arch="$arch"
if [[ "$arch" == x64 ]]; then macho_arch=x86_64; fi
lipo "$app/Contents/MacOS/MIXR AI" -verify_arch "$macho_arch"
lipo "$app/Contents/Resources/backend/mixr-backend" -verify_arch "$macho_arch"
afconvert -f m4af -d aac "$root/website/app/demo/afterglow_drive.mp3" "$work/Smoke.m4a"
MIXR_MUSIC="$work/Music" node "$root/scripts/smoke-desktop.cjs" "$app/Contents/MacOS/MIXR AI" "$work/Smoke.m4a"
