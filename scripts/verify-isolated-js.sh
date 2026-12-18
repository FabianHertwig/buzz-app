#!/bin/bash
# Check the nested app again after signing the outer bundle. Refuse a
# re-sign with desktop entitlements, a different team or the wrong slice.
set -euo pipefail
helper="$1/Contents/Helpers/IsolatedJS.app"
arch="$2"
team=$(codesign --display --verbose=4 "$1" 2>&1 | sed -n 's/^TeamIdentifier=//p')
[[ $team =~ ^[A-Z0-9]{10}$ ]]
test "$(lipo -archs "$helper/Contents/MacOS/IsolatedJS")" = "$arch"
codesign --verify --strict -R "=anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = $team and identifier \"xyz.block.buzz.desktop.isolated-js\"" "$helper"
codesign --display --verbose=2 "$helper" 2>&1 | grep 'flags=.*runtime' >/dev/null
codesign --display --entitlements - --xml "$helper" | python3 -c '
import plistlib, sys
rights = plistlib.loads(sys.stdin.buffer.read())
if list(rights) != ["com.apple.security.app-sandbox"] or rights["com.apple.security.app-sandbox"] is not True:
    raise SystemExit("Unexpected isolated helper entitlements")
'
