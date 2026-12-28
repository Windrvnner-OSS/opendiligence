#!/bin/sh
# Checks the signed OpenDiligence application and its pinned local service.
#   apps/desktop/scripts/validate-app.sh "<App.app>" <version> <channel>
set -eu

[ "$#" -eq 3 ] || { echo "Usage: $0 <App.app> <version> <channel>" >&2; exit 1; }
bundle=$1
version=$2
channel=$3
expected_name=OpenDiligence
expected_exe=OpenDiligence
expected_id=app.opendiligence.desktop
team_id=${SEER_TEAM_ID:?Set SEER_TEAM_ID to the Apple Developer signing team}
plist="$bundle/Contents/Info.plist"

fail() {
  echo "$expected_name.app validation failed: $*" >&2
  exit 1
}

plist_value() {
  /usr/libexec/PlistBuddy -c "Print :$1" "$plist"
}

[ -d "$bundle" ] || fail "$bundle does not exist"
[ "$(basename "$bundle")" = "$expected_name.app" ] || fail "expected $expected_name.app, found $(basename "$bundle")"
[ "$(plist_value CFBundleIdentifier)" = "$expected_id" ] || fail "wrong bundle identifier"
[ "$(plist_value CFBundleExecutable)" = "$expected_exe" ] || fail "wrong executable name"
[ "$(plist_value CFBundleName)" = "$expected_name" ] || fail "wrong bundle name"
[ "$(plist_value CFBundleShortVersionString)" = "$version" ] || fail "wrong version"
plist_value NSMicrophoneUsageDescription > /dev/null || fail "no microphone usage description"
[ -n "$(plist_value NSLocalNetworkUsageDescription 2>/dev/null)" ] || fail "no local network usage description"
if plist_value CFBundleURLTypes >/dev/null 2>&1; then fail "unexpected URL scheme"; fi
[ -s "$bundle/Contents/Resources/icon.icns" ] || fail "missing application icon"
exe="$bundle/Contents/MacOS/$expected_exe"
[ -x "$exe" ] || fail "packaged executable is missing"
[ "$(lipo -archs "$exe")" = "$(uname -m)" ] || fail "packaged executable does not match the native verify runner"
[ "$("$exe" --version)" = "opencode-rune $version ($channel)" ] || fail "$expected_exe --version is not $version ($channel)"

codesign --verify --deep --strict --verbose=2 "$bundle"
# Every library of the bundle: the hardened runtime loads one only with the app's own team's signature.
for code in "$bundle"/Contents/Frameworks/*.dylib; do
  [ -f "$code" ] || continue
  [ "$(lipo -archs "$code")" = "$(uname -m)" ] || fail "${code##*/} does not match the native verify runner"
  codesign -d --verbose=4 "$code" 2>&1 | grep -Fq "TeamIdentifier=$team_id" || fail "${code##*/} is not signed by the app's team"
done
[ ! -e "$bundle/Contents/Frameworks/Squirrel.framework" ] || fail "unexpected updater"
[ ! -e "$bundle/Contents/MacOS/opencode-desktop" ] || fail "unexpected legacy trampoline"
cli="$bundle/Contents/Resources/opencode-cli"
[ -x "$cli" ] && [ ! -L "$cli" ] || fail "missing bundled service or symlink"
[ "$(lipo -archs "$cli")" = "$(uname -m)" ] || fail "wrong service architecture"
codesign -d --verbose=4 "$cli" 2>&1 | grep -Fq "TeamIdentifier=$team_id" || fail "wrong service signing team"
[ "$(cat "$cli.version")" = "$version" ] || fail "wrong bundled service version"
[ "$(shasum -a 256 "$cli" | cut -d ' ' -f 1)" = "$("$exe" --backend-sha256)" ] || fail "wrong bundled service digest"
office="$bundle/Contents/Resources/engines/office/OpenCode Office Engine.app/Contents/MacOS/opencode-office-engine"
[ -x "$office" ] && [ ! -L "$office" ] || fail "missing bundled Office engine or symlink"
[ "$(shasum -a 256 "$office" | cut -d ' ' -f 1)" = "$("$cli" --office-sha256)" ] || fail "wrong bundled Office engine digest"
calc="$bundle/Contents/Resources/engines/calc"
[ -s "$calc/worker.py" ] && [ ! -L "$calc/worker.py" ] || fail "missing bundled Calc worker or symlink"
[ -x "$calc/LibreOffice.app/Contents/MacOS/soffice" ] || fail "missing bundled Calc executable"
[ "$(shasum -a 256 "$calc/manifest.json" | cut -d ' ' -f 1)" = "$("$cli" --calc-sha256)" ] || fail "wrong bundled Calc manifest digest"
codesign --verify --deep --strict "$calc/LibreOffice.app"
signature=$(codesign -d --verbose=4 "$bundle" 2>&1)
printf '%s\n' "$signature" | grep -Fq "Identifier=$expected_id" || fail "code signature has the wrong identifier"
printf '%s\n' "$signature" | grep -Fq "TeamIdentifier=$team_id" || fail "code signature has the wrong team"
printf '%s\n' "$signature" | grep -Fq 'Authority=Developer ID Application:' || fail "not signed for Developer ID distribution"
printf '%s\n' "$signature" | grep -Eq 'flags=.*runtime' || fail "not signed with the hardened runtime"
entitlements=$(codesign -d --entitlements - "$bundle" 2>/dev/null)
printf '%s\n' "$entitlements" | grep -Fq 'com.apple.security.device.audio-input' || fail "microphone entitlement is missing"
if printf '%s\n' "$entitlements" | grep -Fq 'com.apple.security.app-sandbox'; then
  fail "$expected_name must not be sandboxed"
fi

echo "$bundle"
