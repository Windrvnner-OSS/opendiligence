set -euo pipefail
S=/tmp/claude-0/s/551223233298/scratchpad; B=$S/build; E=$B/src/packages/desktop/apps/office-engine
sed -n 40,56p $E/scripts/package-linux.sh
[ -d $E/target ] || cp -r /home/user/opendiligence/packages/desktop/apps/office-engine/target $E/target
r=$(cat $B/engines/office/version); export OPENCODE_OFFICE_ENGINE_VERSION=${r/-/.}
(cd $B/src/packages/desktop && cargo build --release --locked --manifest-path $E/Cargo.toml)
cp $E/target/release/opencode-office-engine "$B/engines/office/OpenCode Office Engine/"; "$B/engines/office/OpenCode Office Engine/opencode-office-engine" --version; echo ENGINE DONE
bash $B/go.sh $B
cd $B/src; sha=$(git rev-parse HEAD); v() { (cd script/owner-test && python3 -B -c "from package_metadata import *;print($1)"); }
export OPENCODE_CLI_VERSION=$(v "service_version('$sha')") OPENCODE_RUNE_VERSION=$(v PACKAGE_VERSION) OPENCODE_CHANNEL=latest OPENCODE_RUNE_BUILD_CHANNEL=stable OPENDILIGENCE_ENGINES=$B/engines GITHUB_SHA=$sha OPENCODE_RUNE_CLI_BIN=$B/src/packages/cli/dist/cli-linux-x64/bin/opencode CEF_PATH=$B/cef; export OPENCODE_VERSION=$OPENCODE_CLI_VERSION
(cd packages/desktop && bash apps/desktop/scripts/package-linux.sh target/release-thin/opencode-desktop $B/out --deb)
rm -rf $B/root; mkdir $B/root; dpkg-deb -x $B/out/*.deb $B/root; echo PACKAGE DONE
