#!/usr/bin/env bash
# The Chrome Web Store images: captures the built extension (dist/extension) at 1280x800 against a
# throwaway host on fixture data (tests/store/store-images.spec.ts), then copies the chosen captures,
# the promo tile and the 128px icon into distribution/chrome-store/images/ and checks every size.
#
#   bash clients/chrome/scripts/store-images.sh
#
# Run `bun run build` (or clients/chrome/check.sh --browser) first. Raw captures stay in
# .local/evidence/CWS-KIT/ui/. Uploads nothing. Run on a Linux box, never on the MacBook.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
repo="$(cd "$here/../.." && pwd)"
raw="$repo/.local/evidence/CWS-KIT/ui"
images="$repo/distribution/chrome-store/images"
t3="$here/../t3"
# shellcheck source=../../t3/scripts/toolchain.sh
source "$t3/scripts/toolchain.sh" && t3_use_toolchain "$t3/toolchain.json" >/dev/null
export CUPOLA_T3_NODE
CUPOLA_T3_NODE="$(command -v node)"

rm -f "$raw"/*.png
(cd "$here" && bunx playwright test --config tests/store/playwright.config.ts)

mkdir -p "$images"
# store name <- capture, in the order the listing uses them.
while read -r name source; do
  cp "$raw/$source" "$images/$name"
done <<'LIST'
screenshot-1-chat-and-diff.png raw-chat-diff.png
screenshot-2-chat.png raw-chat.png
screenshot-3-newtab.png raw-newtab.png
screenshot-4-pairing.png raw-pair-code.png
promo-small-440x280.png raw-promo-small.png
LIST
cp "$here/extension/icons/icon-128.png" "$images/icon-128.png"

# Every image at the size the Store asks for (PNG header width and height).
status=0
for file in "$images"/*.png; do
  # Width, height and PNG colour type (2 = RGB, 6 = RGB with alpha): the Store takes screenshots and
  # promo tiles only as 24-bit PNG without alpha.
  read -r size colour < <(python3 -c 'import struct,sys; d=open(sys.argv[1],"rb").read(26); print("%dx%d %d" % (*struct.unpack(">II", d[16:24]), d[25]))' "$file")
  case "$(basename "$file")" in
    screenshot-*) want=1280x800 ;;
    promo-small-*) want=440x280 ;;
    icon-128.png) want=128x128 ;;
    *) want=unknown ;;
  esac
  echo "$(basename "$file") $size"
  [ "$size" = "$want" ] || { echo "store-images.sh: $(basename "$file") is $size, expected $want" >&2; status=1; }
  if [ "$want" != 128x128 ] && [ "$colour" != 2 ]; then
    echo "store-images.sh: $(basename "$file") has PNG colour type $colour, expected 2 (24-bit, no alpha)" >&2; status=1
  fi
done
exit "$status"
