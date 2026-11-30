#!/usr/bin/env bash
# Puts one release's packages together as the feed every Cupola updater and installer reads, and checks
# it. Publishes nothing.
#
#   scripts/assemble-release.sh VERSION RELEASE_DIR
#
# Reads the feed fragments the package scripts wrote, each beside its archive:
#   RELEASE_DIR/mac/macos-aarch64.json       distribution/macos/app/feed-fragment.sh APP RELEASE_DIR/mac --release
#   RELEASE_DIR/linux/linux-x86_64.json      scripts/release-t3-linux.sh VERSION --arch x64      (optional)
#   RELEASE_DIR/linux/linux-aarch64.json                                                          (optional)
#   RELEASE_DIR/windows/windows-x86_64.json  pwsh scripts/release-t3-windows.ps1 -Version VERSION (optional)
# Writes RELEASE_DIR/feed/: stable.json, versions/VERSION.json, SHA256SUMS, the archives, and this
# checkout's install.sh and install.ps1. A GitHub release's assets are every file in feed/ (asset names
# are flat, so versions/ stays local: the public feed is `releases/latest/download/`, which serves
# stable.json). Serve feed/ on loopback to try an update or an install before publishing:
#   python3 -m http.server --bind 127.0.0.1 --directory RELEASE_DIR/feed PORT
#   CUPOLA_UPDATE_URL=http://127.0.0.1:PORT cupola update --check
set -euo pipefail
cd "$(dirname "$0")/.."
VERSION=${1:?Usage: assemble-release.sh VERSION RELEASE_DIR}
DIR=${2:?Usage: assemble-release.sh VERSION RELEASE_DIR}
[[ "$VERSION" =~ ^[0-9]+([.][0-9]+)*$ ]] || { echo 'The version must be numeric' >&2; exit 2; }
[[ -f $DIR/mac/macos-aarch64.json ]] || { echo "No Mac fragment in $DIR/mac (feed-fragment.sh --release writes it from the notarized, stapled app)" >&2; exit 1; }
fragments=("$DIR/mac/macos-aarch64.json")
for optional in linux/linux-x86_64.json linux/linux-aarch64.json windows/windows-x86_64.json; do
  if [[ -f $DIR/$optional ]]; then fragments+=("$DIR/$optional"); else echo "No $optional: this release has no package for that computer."; fi
done
FEED=$DIR/feed
rm -rf "$FEED"
python3 -I scripts/prepare-cli-feed.py --channel stable --out "$FEED" "${fragments[@]}"
cp install.sh install.ps1 "$FEED/"
python3 -I - "$VERSION" "$FEED" <<'CHECK'
import hashlib, json, sys
from pathlib import Path
version, feed = sys.argv[1], Path(sys.argv[2])
stable = json.loads((feed / 'stable.json').read_text())
pinned = json.loads((feed / 'versions' / f'{version}.json').read_text())
assert stable['version'] == version == pinned['version'], f"the fragments are {stable['version']}, not {version}"
sums = dict(reversed(line.split('  ')) for line in (feed / 'SHA256SUMS').read_text().splitlines())
for target, artifact in stable['artifacts'].items():
    name = artifact['url']
    assert '/' not in name and version in name, f'{target}: {name} is not a flat asset name of this version'
    digest = hashlib.sha256((feed / name).read_bytes()).hexdigest()
    assert digest == artifact['sha256'] == sums[name] == pinned['artifacts'][target]['sha256'], f'{name}: digest mismatch'
    assert pinned['artifacts'][target]['url'] == f'../{name}'
    print(f'ok   {target}: {name} {digest}')
assert 'macos-aarch64' in stable['artifacts']
assets = sorted(path.name for path in feed.iterdir() if path.is_file())
print('Release assets (every file in feed/):', ' '.join(assets))
CHECK
echo "Feed for Cupola $VERSION in $FEED. Nothing published."
