#!/usr/bin/env bash
# Repeats the same suites for 15 minutes, three at once: started by Turbo, or by this script without it.
how=$1; log=$RUNNER_TEMP/tests.log; end=$((SECONDS + 900))
small="legacy script theme nav-menus http-recorder schema update locale data-core util httpapi-codegen codemode data-server protocol ui client data-app site plugin-browser plugin merman latex simulation"
suite() {
  local p; p=$(grep -l "\"name\": \"@opencode/$1\"" packages/*/package.json packages/*/*/package.json 2>/dev/null | head -1); [ -z "$p" ] && return 0
  (cd "$(dirname "$p")" && GITHUB_ACTIONS=false AGENT=0 env -u BEAT_TOKEN bun run test 2>&1 | grep -aE '^\(fail\)' | tr -d '\r' >> "$log") || true
}
loop() { local n=0 d; while [ $SECONDS -lt $end ]; do n=$((n + 1)); echo "$(date -u +%T) RUN $n $*" | cut -c1-60 >> "$log"; for d in "$@"; do suite "$d"; [ $SECONDS -ge $end ] && break; done; done; }
if [ "$how" = script ]; then
  loop server & loop ai & loop $small & wait %1 %2 %3
else
  n=0
  while [ $SECONDS -lt $end ]; do
    n=$((n + 1)); echo "$(date -u +%T) RUN $n turbo" >> "$log"
    GITHUB_ACTIONS=false AGENT=0 env -u BEAT_TOKEN bun turbo test --concurrency=3 --continue --force --filter='!@opencode/core' --filter='!@opencode/cli' --filter='!@opencode/tui' --filter='!@opencode/sdk' 2>&1 | grep -aE '^\(fail\)|Tasks:|Time:' | tr -d '\r' >> "$log" || true
  done
fi
touch "$RUNNER_TEMP/tests.done"
