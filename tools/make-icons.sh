#!/bin/zsh
# Rebuild the app icons from note.svg with ImageMagick (its SVG renderer
# ignores gradients, so the background is drawn by ImageMagick itself).
set -e
ROOT=${0:A:h:h}
cd "$ROOT/tools"
magick -size 1024x1024 -define gradient:direction=SouthEast gradient:'#ff6a75'-'#c0105a' \
  \( -size 1024x1024 radial-gradient:'rgba(255,255,255,0.32)'-'rgba(255,255,255,0)' -geometry -250-350 \) -compose over -composite \
  \( -background none -density 300 note.svg -resize 1024x1024 \) -compose over -composite icon-1024.png
cd "$ROOT"
magick tools/icon-1024.png -resize 512x512 icons/icon-512.png
magick tools/icon-1024.png -resize 192x192 icons/icon-192.png
magick tools/icon-1024.png -resize 180x180 icons/apple-touch-icon.png
magick tools/icon-1024.png -resize 400x400 -gravity center -background '#e0205a' -extent 512x512 icons/icon-maskable-512.png
rm tools/icon-1024.png
