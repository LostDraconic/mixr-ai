#!/usr/bin/env bash
set -euo pipefail

installer_dir=${1:?Pass the directory containing the three installer artifacts}
site_dir=${2:?Pass the checkout of the public website repository}
repo=LostDraconic/LostDraconic.github.io
version=$(node -p 'require("./desktop/package.json").version')
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "Invalid release version: $version" >&2; exit 1; }
tag="v$version"
files=("MIXR-AI-$version-mac-arm64.dmg" "MIXR-AI-$version-mac-x64.dmg" "MIXR-AI-Setup-$version.exe")
for file in "${files[@]}"; do
  [[ -s "$installer_dir/$file" ]] || { echo "Missing installer: $file" >&2; exit 1; }
done
[[ -s website/app/index.html ]] || { echo 'Build the browser app before publishing.' >&2; exit 1; }

# The checkout may already serve a newer version (for example, after a rollback in the source repo).
published=$(sed -nE 's@.*\/releases/download/v([0-9]+\.[0-9]+\.[0-9]+)/MIXR-AI-Setup-[^"]+.*@\1@p' "$site_dir/index.html" | sort -Vu | tail -n 1)
if [[ -n $published && $(printf '%s\n' "$published" "$version" | sort -V | tail -n 1) != "$version" ]]; then
  echo "Website already serves v$published; skipping $tag."
  exit 0
fi

# Prepare the known website paths without replacing repository settings or its custom domain.
sed -E "s@(releases/download/)v[0-9]+\.[0-9]+\.[0-9]+/(MIXR-AI-(Setup-)?)[0-9]+\.[0-9]+\.[0-9]+@\1$tag/\2$version@g;
        s@>v[0-9]+\.[0-9]+\.[0-9]+ · <a href=\"https://github.com/$repo/releases\"@>$tag · <a href=\"https://github.com/$repo/releases\"@g" \
  website/index.html > "$site_dir/index.html"
rsync -a website/assets/ "$site_dir/assets/"
rsync -a --delete website/app/ "$site_dir/app/"

base="https://github.com/$repo/releases/download/$tag"
for file in "${files[@]}"; do
  grep -Fq "href=\"$base/$file\"" "$site_dir/index.html" || { echo "Missing website link: $file" >&2; exit 1; }
done

# Stage new releases as drafts so partial uploads never become the latest public release.
release=$(gh api --paginate "repos/$repo/releases?per_page=100" | jq -s -c --arg tag "$tag" '[.[][] | select(.tag_name == $tag)] | first // empty')
if [[ -z $release ]]; then
  gh release create "$tag" --draft --repo "$repo" --title "MIXR AI $version" \
    --notes "MIXR AI for macOS 15+ (Apple Silicon or Intel) and 64-bit Windows 10/11. Source revision: ${GITHUB_SHA:-unknown}."
  release='{"draft":true,"assets":[]}'
fi
for file in "${files[@]}"; do
  if ! jq -e --arg file "$file" '.assets | any(.name == $file and .state == "uploaded" and .size > 0)' <<< "$release" > /dev/null; then
    # Replace only an incomplete upload; leave complete files for an existing version intact.
    gh release upload "$tag" "$installer_dir/$file" --repo "$repo" --clobber
  fi
done
if [[ $(jq -r .draft <<< "$release") == true ]]; then
  gh release edit "$tag" --repo "$repo" --draft=false
fi

# Confirm that signed-out visitors can fetch each installer before changing the live page.
for file in "${files[@]}"; do
  response=$(curl -q --fail --silent --show-error --location --retry 4 --retry-all-errors \
    --range 0-0 --max-filesize 1024 --max-time 20 --output /dev/null \
    --write-out '%{http_code} %{size_download}' "$base/$file")
  [[ $response == '206 1' ]] || { echo "Public download did not return installer bytes: $file" >&2; exit 1; }
done

git -C "$site_dir" add -- index.html assets app
if git -C "$site_dir" diff --cached --quiet; then
  echo 'Website is already up to date.'
  exit 0
fi
git -C "$site_dir" -c user.name='MIXR AI Release' -c user.email='41898282+github-actions[bot]@users.noreply.github.com' \
  commit -m "Publish MIXR AI $tag website"
git -C "$site_dir" push origin HEAD:main
