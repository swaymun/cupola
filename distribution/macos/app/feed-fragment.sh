#!/usr/bin/env bash
# The Mac app's release archive and feed fragment, in the form every Cupola updater reads: the Rust host's
# (Cupola 1.0.x, crates/wonderd/src/headless/macos.rs `update`) and this host's (`cupola update`,
# clients/t3/cupola/cli/src/update.ts). Never notarizes, uploads or publishes.
#
#   distribution/macos/app/feed-fragment.sh STAGING/Cupola.app OUT_DIR [--release]
#
# Writes OUT_DIR/Cupola-<version>.zip (one top-level `Cupola.app`, zipped with `ditto --norsrc`: Cupola
# 1.0.x unpacks with `tar -xf`, which writes a zip's AppleDouble entries as `._` files, and those break the
# signature of the embedded framework) and OUT_DIR/macos-<arch>.json:
#
#   { "version": "<version>", "artifacts": { "macos-aarch64": { "url": "Cupola-<version>.zip", "sha256": "<64 hex>" } } }
#
# which scripts/prepare-cli-feed.py assembles into stable.json and versions/<version>.json.
#
# What an installed Cupola checks before it replaces itself with this app, 1.0.x and 2.x alike: the bundle
# identifier it has itself, `CFBundleExecutable` cupola, `LSUIElement`, `CFBundleVersion` equal to the feed's
# version, `Contents/MacOS/cupola --version --json` saying that version, a valid Developer ID signature of
# team 8KKNVD7758, Gatekeeper's assessment (`spctl --assess --type execute`: the app must be notarized) and,
# in 1.0.x, a stapled ticket (`xcrun stapler validate`). This script checks all of it and says which are
# missing; with --release a missing one fails, so an archive no installed Cupola would take is not put in a feed.
set -euo pipefail
APP=${1:?Usage: feed-fragment.sh STAGING/Cupola.app OUT_DIR [--release]}
OUT=${2:?Usage: feed-fragment.sh STAGING/Cupola.app OUT_DIR [--release]}
RELEASE=0
[[ ${3:-} == --release ]] && RELEASE=1
[[ -d $APP && $(basename "$APP") == Cupola.app ]] || { echo "Not a Cupola.app: $APP" >&2; exit 2; }
plist() { /usr/libexec/PlistBuddy -c "Print :$1" "$APP/Contents/Info.plist"; }
VERSION=$(plist CFBundleVersion)
[[ $VERSION =~ ^[0-9]+([.][0-9]+)*$ ]] || { echo "CFBundleVersion is not numeric: $VERSION" >&2; exit 1; }
ARCH=$(uname -m); [[ $ARCH == arm64 ]] && ARCH=aarch64
missing=0
need() {  # need WHAT COMMAND...: a property an installed Cupola requires of an update
  if "${@:2}" >/dev/null 2>&1; then echo "ok       $1"; else echo "MISSING  $1"; missing=$((missing + 1)); fi
}
need "CFBundleExecutable is cupola" test "$(plist CFBundleExecutable)" = cupola
need "LSUIElement is true" test "$(plist LSUIElement)" = true
need "CFBundleShortVersionString is $VERSION" test "$(plist CFBundleShortVersionString)" = "$VERSION"
says_version() { [[ $("$APP/Contents/MacOS/cupola" version --json | python3 -I -c 'import json,sys; print(json.load(sys.stdin)["version"])') == "$VERSION" ]]; }
need "cupola --version --json says $VERSION" says_version
need "the signature is valid (codesign --verify --deep --strict)" /usr/bin/codesign --verify --deep --strict "$APP"
developer_id() { local info; info=$(/usr/bin/codesign -dvv "$APP" 2>&1); [[ $info == *'TeamIdentifier=8KKNVD7758'* && $info == *'Authority=Developer ID Application:'* ]]; }
need "signed by Cupola's Developer ID team (8KKNVD7758)" developer_id
need "the computer helper is signed (Contents/Helpers/WonderComputerUse)" /usr/bin/codesign -d -r- "$APP/Contents/Helpers/WonderComputerUse"
need "Gatekeeper accepts it: notarized (spctl --assess --type execute)" /usr/sbin/spctl --assess --type execute "$APP"
need "the notarization ticket is stapled (xcrun stapler validate)" /usr/bin/xcrun stapler validate "$APP"
if (( missing > 0 )); then
  echo "$missing check(s) missing: an installed Cupola refuses this app as an update and changes nothing." >&2
  (( RELEASE == 0 )) || exit 1
fi
mkdir -p "$OUT"
ZIP="$OUT/Cupola-$VERSION.zip"
rm -f "$ZIP"
/usr/bin/ditto -c -k --norsrc --keepParent "$APP" "$ZIP"
# Unpacked the way each updater unpacks it, the app is still the signed app: 1.0.x with tar, 2.x with ditto.
SCRATCH=$(mktemp -d "${TMPDIR:-/tmp}/cupola-feed-fragment-XXXXXX")
trap 'rm -rf "$SCRATCH"' EXIT
mkdir "$SCRATCH/tar" "$SCRATCH/ditto"
tar -xf "$ZIP" -C "$SCRATCH/tar" && /usr/bin/ditto -x -k "$ZIP" "$SCRATCH/ditto"
for how in tar ditto; do
  [[ -x $SCRATCH/$how/Cupola.app/Contents/MacOS/cupola ]] || { echo "The archive does not unpack to Cupola.app with $how" >&2; exit 1; }
  if /usr/bin/codesign -dv "$APP" >/dev/null 2>&1; then
    /usr/bin/codesign --verify --deep --strict "$SCRATCH/$how/Cupola.app" || { echo "Unpacked with $how, the app's signature no longer holds" >&2; exit 1; }
  fi
done
echo "ok       the archive unpacks to the signed app with tar (1.0.x) and with ditto (2.x)"
SHA=$(/usr/bin/shasum -a 256 "$ZIP" | cut -d' ' -f1)
printf '{\n  "version": "%s",\n  "artifacts": {\n    "macos-%s": {\n      "url": "Cupola-%s.zip",\n      "sha256": "%s"\n    }\n  }\n}\n' \
  "$VERSION" "$ARCH" "$VERSION" "$SHA" > "$OUT/macos-$ARCH.json"
echo "$ZIP"
echo "$OUT/macos-$ARCH.json (sha256 $SHA)"
