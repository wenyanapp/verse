#!/bin/zsh
# Rebuild the app icons from icon.svg. Chrome renders the SVG (ImageMagick's
# own renderer drops gradients and stroked arcs); ImageMagick resizes.
set -e
ROOT=${0:A:h:h}
CHROME="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
T=$(mktemp -d)
print '<html><body style="margin:0"><img src="icon.svg" width="1024" height="1024" style="display:block"></body></html>' > "$T/page.html"
cp "$ROOT/tools/icon.svg" "$T/icon.svg"
"$CHROME" --headless=new --disable-gpu --hide-scrollbars --window-size=1024,1024 --screenshot="$T/icon.png" "file://$T/page.html" 2>/dev/null
cd "$ROOT"
magick "$T/icon.png" -resize 512x512 icons/icon-512.png
magick "$T/icon.png" -resize 192x192 icons/icon-192.png
magick "$T/icon.png" -resize 180x180 icons/apple-touch-icon.png
# Maskable: keep the note inside the 80% safe circle.
magick "$T/icon.png" -resize 400x400 -gravity center -background '#f5f5f7' -extent 512x512 icons/icon-maskable-512.png
# The native shell's icon: one 1024 px PNG, no alpha channel (App Store rule, also enforced by actool).
magick "$T/icon.png" -alpha off ios/VerseShell/Assets.xcassets/AppIcon.appiconset/icon-1024.png
rm -r "$T"
