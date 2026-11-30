#!/usr/bin/env bash
# The Chrome Web Store upload: builds the extension, zips it without the manifest's "key" (the Store
# refuses one) into .local/release/chrome-store/cupola-<version>.zip with its SHA-256, then loads that
# exact zip unpacked in Playwright's Chromium (tests/browser/store-zip.spec.ts). Uploads nothing.
#
#   bash clients/chrome/scripts/store-build.sh              build, zip, load-check
#   bash clients/chrome/scripts/store-build.sh --no-build   zip the existing dist/extension, load-check
#
# Needs what `clients/chrome/check.sh --browser` needs (it installs clients/t3 and Chromium; run it
# once first on a fresh box). Run on a Linux box, never on the MacBook.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
build=1
for arg in "$@"; do
  case "$arg" in
    --no-build) build=0 ;;
    -h|--help) sed -n '2,10p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "store-build.sh: unknown argument: $arg (use --no-build or --help)" >&2; exit 2 ;;
  esac
done

t3="$here/../t3"
# shellcheck source=../../t3/scripts/toolchain.sh
source "$t3/scripts/toolchain.sh" && t3_use_toolchain "$t3/toolchain.json" >/dev/null

cd "$here"
if [ "$build" = 1 ]; then
  bun install --frozen-lockfile
  bun run build
fi
out="$(node extension/build/store.ts)"
echo "$out"
zip_path="$(printf '%s\n' "$out" | sed -n 's/^Store zip: \(.*\.zip\) (.*/\1/p')"
[ -f "$zip_path" ] || { echo "store-build.sh: no zip reported" >&2; exit 1; }
CUPOLA_STORE_ZIP="$zip_path" bunx playwright test --config tests/browser/playwright.config.ts store-zip.spec.ts
echo "Store zip ready to upload by hand: $zip_path"
