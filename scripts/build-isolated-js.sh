#!/bin/bash
# Build the nested app separately. It must never receive the desktop entitlements.
set -euo pipefail
target=${1:-$(rustc -vV | sed -n 's/^host: //p')}
case "$target" in
  aarch64-apple-darwin|x86_64-apple-darwin) ;;
  *) exit 1 ;;
esac
export MACOSX_DEPLOYMENT_TARGET=12.0
cargo build --locked --release --target "$target" -p buzz-isolated-js
base="${CARGO_TARGET_DIR:-target}/$target/release"
bundle="$base/IsolatedJS.app"
stage=$(mktemp -d "$base/isolated.XXXXXX")
mkdir -p "$stage/Contents/MacOS"
cp "$base/buzz-isolated-js" "$stage/Contents/MacOS/IsolatedJS"
cat > "$stage/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key><string>xyz.block.buzz.desktop.isolated-js</string>
  <key>CFBundleExecutable</key><string>IsolatedJS</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>LSBackgroundOnly</key><true/>
  <key>LSMinimumSystemVersion</key><string>12.0</string>
</dict>
</plist>
PLIST
rm -rf "$bundle"
mv "$stage" "$bundle"
