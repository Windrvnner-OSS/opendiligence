#!/usr/bin/env bash
# watch.sh <name> <every> <stall>: starts watch.ts as the Windows system account, outside this session.
cat > "$RUNNER_TEMP/watch.json" <<JSON
{"name":"$1","done":"$(cygpath -m "$RUNNER_TEMP")/tests.done","log":"$(cygpath -m "$RUNNER_TEMP")/tests.log","token":"$BEAT_TOKEN","repo":"$GITHUB_REPOSITORY","sha":"$GITHUB_SHA","every":$2,"stall":$3}
JSON
printf '@echo off\r\n"%s" "%s" "%s" > "%s" 2>&1\r\n' "$(cygpath -w "$(command -v bun)")" "$(cygpath -w "$PWD/.github/probe/watch.ts")" "$(cygpath -w "$RUNNER_TEMP/watch.json")" "$(cygpath -w "$RUNNER_TEMP/watch.txt")" > "$RUNNER_TEMP/watch.cmd"
export MSYS_NO_PATHCONV=1
schtasks /create /tn watch /ru SYSTEM /rl HIGHEST /sc once /st 23:59 /f /tr "$(cygpath -w "$RUNNER_TEMP/watch.cmd")"
schtasks /run /tn watch
for i in $(seq 1 60); do [ -e "$RUNNER_TEMP/tests.done.ready" ] && break; sleep 1; done
[ -e "$RUNNER_TEMP/tests.done.ready" ] && echo "watching" || { echo "no watcher"; cat "$RUNNER_TEMP/watch.txt"; }
