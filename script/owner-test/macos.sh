#!/usr/bin/env bash
# Build the Apple Silicon owner-test app from the pinned native inputs.
set -euo pipefail

if [[ $(uname -s) != Darwin || $(uname -m) != arm64 ]]; then
  echo 'Run on native Apple Silicon macOS.' >&2
  exit 1
fi
: "${OPENCODE_RUNE_CLI_BIN:?Set the absolute CLI path}"
: "${OPENDILIGENCE_ENGINES:?Set the absolute native engines directory}"
: "${OPENCODE_RUNE_VERSION:?Set the build version}"
: "${OPENCODE_CLI_VERSION:?Set the bundled service version}"
: "${OD_OUTPUT:?Set the package output directory}"
[[ "${OPENCODE_RUNE_BUILD_CHANNEL:-}" == stable ]] || { echo 'Set OPENCODE_RUNE_BUILD_CHANNEL=stable.' >&2; exit 1; }
[[ "$OPENCODE_RUNE_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.+-]+)?$ ]] || { echo 'Invalid build version.' >&2; exit 1; }
case "${OD_CANDIDATE:-}" in F|X) ;; *) echo 'Set OD_CANDIDATE to F or X.' >&2; exit 1 ;; esac
if [[ "$OPENCODE_RUNE_CLI_BIN" != /* || ! -x "$OPENCODE_RUNE_CLI_BIN" ||
      "$OPENDILIGENCE_ENGINES" != /* || ! -d "$OPENDILIGENCE_ENGINES" ]]; then
  echo 'Use absolute paths to the native CLI and engines.' >&2
  exit 1
fi

repo=$(cd "$(dirname "$0")/../.." && pwd)
mkdir -p "$OD_OUTPUT"
output=$(cd "$OD_OUTPUT" && pwd)
work=$(mktemp -d "${TMPDIR:-/tmp}/od-macos.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
export OPENCODE_RUNE_TARGET=aarch64-apple-darwin OPENCODE_RUNE_PROFILE=release-thin
export OPENCODE_NO_PGO=1 OPENCODE_RUNE_PGO_TRAIN=0 OPENCODE_RUNE_LAYERS=0
export OPENCODE_RUNE_STAGE_ONLY=1 OPENCODE_RUNE_SKIP_CARGO_BUILD=0
unset GITHUB_HEAD_REF OPENCODE_RUNE_PGO_PROFILE OPENCODE_RUNE_PGO_STAMP
(
  cd "$repo/packages/desktop"
  bash apps/desktop/scripts/build-app.sh "$work"
)

app="$work/OpenDiligence.app"
# Apple's marketing version is a numeric triplet. The prerelease label stays
# in the desktop build identity and the distributed archive name.
if [[ "$OD_CANDIDATE" == F ]]; then
  /usr/bin/plutil -replace CFBundleShortVersionString -string "${OPENCODE_RUNE_VERSION%%-*}" "$app/Contents/Info.plist"
fi
exe="$app/Contents/MacOS/OpenDiligence"
cli="$app/Contents/Resources/opencode-cli"
engines="$app/Contents/Resources/engines"
office="$engines/office/OpenCode Office Engine.app/Contents/MacOS/opencode-office-engine"
browser="$engines/browser/OpenCode Browser Engine.app/Contents"
frameworks="$browser/Frameworks"
binaries=("$exe" "$cli" "$office" "$browser/MacOS/opencode-browser-engine"
  "$frameworks/Chromium Embedded Framework.framework/Chromium Embedded Framework")
for suffix in "Helper" "Helper (GPU)" "Helper (Renderer)" "Helper (Plugin)" "Helper (Alerts)"; do
  name="opencode-browser-engine $suffix"
  binaries+=("$frameworks/$name.app/Contents/MacOS/$name")
done
for binary in "${binaries[@]}"; do
  [[ -x "$binary" && $(lipo -archs "$binary") == arm64 ]] || { echo "Expected executable arm64 binary: $binary" >&2; exit 1; }
done
sha256() { shasum -a 256 "$1" | cut -d ' ' -f 1; }
[[ $(sha256 "$cli") == "$("$exe" --backend-sha256)" ]] || { echo 'Wrong packaged backend digest.' >&2; exit 1; }
[[ $(sha256 "$office") == "$("$cli" --office-sha256)" ]] || { echo 'Wrong packaged Office digest.' >&2; exit 1; }
workbook="$(dirname "$office")/opencode-workbook"
if [[ "$OD_CANDIDATE" == X ]]; then
  [[ -x "$workbook" && $(lipo -archs "$workbook") == arm64 ]] || { echo 'Expected executable arm64 workbook component.' >&2; exit 1; }
  [[ $(sha256 "$workbook") == "${OPENDILIGENCE_WORKBOOK_SHA256:-}" ]] || { echo 'Wrong packaged workbook digest.' >&2; exit 1; }
elif [[ -e "$workbook" ]]; then
  echo 'Unexpected workbook component in F.' >&2
  exit 1
fi
"$exe" --office-check

package="OpenDiligence-$OPENCODE_RUNE_VERSION-macos-arm64.zip"
/usr/bin/ditto -c -k --norsrc --keepParent "$app" "$work/$package"
mv "$work/$package" "$output/$package"
