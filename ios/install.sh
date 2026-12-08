#!/bin/zsh
# Build the Verse shell and install it on the iPhone. Free-team signing lasts
# 7 days: run this again (iPhone unlocked, on USB or the same Wi-Fi) to renew.
#   ./ios/install.sh [device-udid]
set -e
ROOT=${0:A:h}
UDID=${1:-00008150-001E5DE111E3C01C}   # iPhone 17 Pro
# Derived data stays out of ~/Documents (codesign rejects iCloud-touched bundles).
DD=~/Library/Developer/Xcode/DerivedData/VerseShell
cd "$ROOT"
xcodegen generate -q
xcodebuild -project VerseShell.xcodeproj -scheme VerseShell -configuration Release \
  -destination 'generic/platform=iOS' -derivedDataPath "$DD" -allowProvisioningUpdates -quiet build
xcrun devicectl device install app --device "$UDID" "$DD/Build/Products/Release-iphoneos/Verse.app"
