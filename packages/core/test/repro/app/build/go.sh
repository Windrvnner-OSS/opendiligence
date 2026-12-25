set -euo pipefail
B=$1; cd $B/src; export BUN_INSTALL_CACHE_DIR=${BUN_INSTALL_CACHE_DIR:-/root/.bun/install/cache}
bun install 2>&1 | tail -1
sha=$(git rev-parse HEAD); v=$(cd script/owner-test && python3 -B -c "from package_metadata import service_version;print(service_version('$sha'))"); p=$(cd script/owner-test && python3 -B -c "from package_metadata import PACKAGE_VERSION;print(PACKAGE_VERSION)")
export OPENCODE_VERSION=$v OPENCODE_CHANNEL=latest OPENCODE_CLI_VERSION=$v OPENCODE_RUNE_VERSION=$p OPENCODE_RUNE_BUILD_CHANNEL=stable OPENDILIGENCE_ENGINES=$B/engines CEF_PATH=$B/cef GITHUB_SHA=$sha
O="$B/engines/office/OpenCode Office Engine"
export OPENDILIGENCE_OFFICE_SHA256=$(sha256sum "$O/opencode-office-engine"|cut -c1-64) OPENDILIGENCE_WORKBOOK_SHA256=$(sha256sum "$O/opencode-workbook"|cut -c1-64)
(cd packages/cli && bun run build --single --skip-install --skip-web-ui); echo "CLI DONE $(date +%T)"
export OPENCODE_RUNE_CLI_BIN=$B/src/packages/cli/dist/cli-linux-x64/bin/opencode
export CARGO_PROFILE_RELEASE_THIN_LTO=false CARGO_PROFILE_RELEASE_THIN_CODEGEN_UNITS=16 CARGO_INCREMENTAL=0
cd packages/desktop && cargo build --locked --profile release-thin -p opencode-desktop && echo "DESKTOP DONE $(date +%T)"
