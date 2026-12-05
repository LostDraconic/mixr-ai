# Publishes website/ to https://lostdraconic.github.io (public repo LostDraconic/LostDraconic.github.io).
# Optional: -Release 0.2.4 uploads the Windows EXE and both macOS DMGs before publishing.
# -InstallerDir can point at the directory containing downloaded Desktop installers workflow artifacts.
# Remember to update the version/download links in website/index.html when releasing a new version.
param([string]$Release, [string]$InstallerDir)
$ErrorActionPreference = 'Stop'
$env:Path = "C:\Program Files\Git\cmd;C:\Program Files\GitHub CLI;" + $env:Path
$root = Split-Path $PSScriptRoot -Parent
$repo = 'LostDraconic/LostDraconic.github.io'
if (-not $InstallerDir) { $InstallerDir = Join-Path $root 'desktop\dist' }
$site = Get-Content (Join-Path $root 'website\index.html') -Raw
$installerLinks = [regex]::Matches($site, ('https://github\.com/' + [regex]::Escape($repo) + '/releases/download/(?<tag>v[^/]+)/(?<file>[^"]+)'))
if ($installerLinks.Count -eq 0) { throw 'No installer links found in website/index.html.' }

if ($Release) {
  $tag = "v$Release"
  $assets = @("MIXR-AI-Setup-$Release.exe", "MIXR-AI-$Release-mac-arm64.dmg", "MIXR-AI-$Release-mac-x64.dmg")
  foreach ($asset in $assets) {
    if (-not $site.Contains("/releases/download/$tag/$asset")) { throw "Update website/index.html with the $asset download link first." }
  }
  $releaseJson = gh release view $tag --repo $repo --json assets 2>$null
  $hasRelease = $LASTEXITCODE -eq 0
  $existing = @()
  if ($hasRelease) { $existing = ($releaseJson | ConvertFrom-Json).assets.name }
  $upload = @(foreach ($asset in $assets | Where-Object { $_ -notin $existing }) {
    $files = @(Get-ChildItem -LiteralPath $InstallerDir -Filter $asset -Recurse -File)
    if ($files.Count -ne 1) { throw "Expected exactly one $asset under $InstallerDir; found $($files.Count)." }
    $files[0].FullName
  })
  if ($upload.Count -gt 0) {
    if ($hasRelease) {
      gh release upload $tag @upload --repo $repo
    } else {
      gh release create $tag @upload --repo $repo --title "MIXR AI $Release" --notes "MIXR AI $Release for macOS 15+ (Apple Silicon and Intel) and Windows 10/11. Website: https://lostdraconic.github.io"
    }
    if ($LASTEXITCODE) { throw "Could not publish installers to $repo." }
  }
}

foreach ($releaseLinks in ($installerLinks | Group-Object { $_.Groups['tag'].Value })) {
  $releaseJson = gh release view $releaseLinks.Name --repo $repo --json assets,isDraft
  if ($LASTEXITCODE) { throw "Could not verify public release $($releaseLinks.Name)." }
  $info = $releaseJson | ConvertFrom-Json
  if ($info.isDraft) { throw "Publish the $($releaseLinks.Name) release before updating the website." }
  $published = @($info.assets | Where-Object { $_.state -eq 'uploaded' } | ForEach-Object { $_.name })
  foreach ($link in $releaseLinks.Group) {
    $asset = $link.Groups['file'].Value
    if ($asset -notin $published) { throw "Publish $asset before updating the website." }
  }
}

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
} finally { Pop-Location }
