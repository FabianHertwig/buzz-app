#!/bin/bash
# No desktop launch or Developer ID required.
set -euo pipefail
target=$(rustc -vV | sed -n 's/^host: //p')
bash scripts/build-isolated-js.sh "$target"
base="${CARGO_TARGET_DIR:-target}/$target/release"
temp=$(mktemp -d "$base/test-isolated.XXXXXX")
trap 'rm -rf "$temp"' EXIT
host="$temp/Probe.app"
mkdir -p "$host/Contents/MacOS" "$host/Contents/Helpers"
app="$host/Contents/Helpers/IsolatedJS.app"
cp -R "$base/IsolatedJS.app" "$app"
plutil -replace CFBundleIdentifier -string org.example.buzz.isolated-js-tests "$app/Contents/Info.plist"
codesign --force --sign - --options runtime --entitlements crates/isolated-js/entitlements.plist "$app"
codesign --verify --strict "$app"
cp "$app/Contents/Info.plist" "$host/Contents/Info.plist"
plutil -replace CFBundleIdentifier -string org.example.buzz.probe "$host/Contents/Info.plist"
plutil -replace CFBundleExecutable -string Probe "$host/Contents/Info.plist"
probe="$host/Contents/MacOS/Probe"
clang -mmacosx-version-min=12.0 -fobjc-arc -framework Foundation -framework Security src-tauri/tests/isolated-launch.m -o "$probe"
codesign --force --sign - --options runtime "$host"
codesign --verify --deep --strict "$host"
"$probe"
export TEST_ISOLATED_JS="$(realpath "$app/Contents/MacOS/IsolatedJS")"
cargo test --locked -p Buzz --lib isolated:: -- --include-ignored
# A valid signature without App Sandbox must fail before launch.
codesign --force --sign - --options runtime "$app"
result=0
"$probe" || result=$?
test "$result" = 2
