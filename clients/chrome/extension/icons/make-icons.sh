#!/usr/bin/env bash
# Makes the extension's icons from Cupola's app icon (the iOS asset catalog artwork), with the same
# rounded corners at every size. Rerun after the app icon changes: needs ImageMagick (`convert`).
#
# The 128px icon (the install dialog, chrome://extensions and the Chrome Web Store) follows Chrome's
# icon guidance: 96x96 artwork centred in 16px of transparent padding. The toolbar sizes are full bleed.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
source_icon="$here/../../../../apps/ios/Wonder/Assets.xcassets/AppIcon.appiconset/AppIcon.png"
for size in 16 32 48 128; do
  art=$size
  [ "$size" = 128 ] && art=96
  radius=$(( art * 22 / 100 ))
  convert "$source_icon" -resize "${art}x${art}" -alpha set \
    \( -size "${art}x${art}" xc:none -fill white \
       -draw "roundrectangle 0,0,$((art - 1)),$((art - 1)),$radius,$radius" \) \
    -compose DstIn -composite -compose over -background none -gravity center -extent "${size}x${size}" \
    -strip "PNG32:$here/icon-$size.png"
done
echo "Wrote icon-16.png icon-32.png icon-48.png icon-128.png in $here"
