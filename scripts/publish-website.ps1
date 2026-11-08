# Publishes website/ to https://lostdraconic.github.io (public repo LostDraconic/LostDraconic.github.io).
# Optional: -Release 0.2.0 also uploads desktop\dist\MIXR-AI-Setup-<version>.exe as a GitHub release.
# Remember to update the version/download links in website/index.html when releasing a new version.
param([string]$Release)
$ErrorActionPreference = 'Stop'
$env:Path = "C:\Program Files\Git\cmd;C:\Program Files\GitHub CLI;" + $env:Path
$root = Split-Path $PSScriptRoot -Parent
# build the browser version of the app into website/app (demo tracks: scripts/make-web-demo.mjs)
Push-Location (Join-Path $root 'frontend'); try { npm run build:web; if ($LASTEXITCODE) { throw 'web build failed' } } finally { Pop-Location }
if (-not (Test-Path (Join-Path $root 'website\app\demo\index.json'))) { Push-Location $root; try { node scripts\make-web-demo.mjs } finally { Pop-Location } }
$tmp = Join-Path $env:TEMP 'mixr-site-publish'
Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
git clone -q https://github.com/LostDraconic/LostDraconic.github.io.git $tmp
Get-ChildItem $tmp -Exclude '.git' | Remove-Item -Recurse -Force
Copy-Item (Join-Path $root 'website\*') $tmp -Recurse
New-Item (Join-Path $tmp '.nojekyll') -ItemType File -Force | Out-Null
Push-Location $tmp
try {
  git config user.name (git -C $root config user.name)
  git config user.email (git -C $root config user.email)
  git add -A
  if (git status --porcelain) { git commit -q -m 'Update website'; git push -q; Write-Host 'Website pushed; live in about a minute.' } else { Write-Host 'Website unchanged.' }
  if ($Release) {
    $exe = Join-Path $root "desktop\dist\MIXR-AI-Setup-$Release.exe"
    gh release create "v$Release" $exe --repo LostDraconic/LostDraconic.github.io --title "MIXR AI $Release" --notes "MIXR AI $Release for Windows 10/11. Website: https://lostdraconic.github.io"
  }
} finally { Pop-Location }
