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
# The engines and service are already signed and pinned. Seal the app around them so a downloaded
# copy offers Open Anyway instead of reading as damaged.
codesign --force --sign - "$app"
codesign --verify --deep --strict "$app"

package="OpenDiligence-$OPENCODE_RUNE_VERSION-macos-arm64.zip"
/usr/bin/ditto -c -k --norsrc --keepParent "$app" "$work/$package"
mv "$work/$package" "$output/$package"
