#!/bin/zsh
# Stamp the service worker's cache version with a hash of the shell files.
# Run before every deploy: without a new VERSION, installed copies keep
# serving the previous build from their cache.
set -e
ROOT=${0:A:h}
cd "$ROOT"
files=(index.html manifest.webmanifest css/*.css js/*.js icons/*.png)
hash=$(cat $files | shasum -a 256 | cut -c1-10)
sed -i '' "s/^const VERSION = '.*';/const VERSION = '$hash';/" sw.js
grep -n "^const VERSION" sw.js
