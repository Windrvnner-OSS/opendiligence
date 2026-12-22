#!/usr/bin/env bash
# Repeats one group of suites for 15 minutes, noting what runs, to see which group loses machines.
group=$1; log=$RUNNER_TEMP/tests.log; end=$((SECONDS + 900)); : > "$log"
case $group in
  idle) dirs="" ;;
  server) dirs="server" ;;
  ai) dirs="ai" ;;
  small) dirs="legacy script theme nav-menus http-recorder schema update locale data-core util httpapi-codegen codemode data-server protocol ui client data-app site plugin-browser plugin merman latex simulation" ;;
esac
n=0
while [ $SECONDS -lt $end ]; do
  n=$((n + 1))
  [ -z "$dirs" ] && { echo "$(date -u +%T) idle" >> "$log"; sleep 20; continue; }
  for d in $dirs; do
    p=$(grep -l "\"name\": \"@opencode/$d\"" packages/*/package.json packages/*/*/package.json 2>/dev/null | head -1); [ -z "$p" ] && continue
    echo "$(date -u +%T) RUN $n $d" >> "$log"
    (cd "$(dirname "$p")" && GITHUB_ACTIONS=false AGENT=0 env -u BEAT_TOKEN timeout 400 bun run test 2>&1 | grep -aE '\.test\.tsx?:|^\(fail\)|^Ran |^ +[0-9]+ fail' | tr -d '\r' | sed "s/^/$(date -u +%T) /" >> "$log") || true
    [ $SECONDS -ge $end ] && break
  done
done
touch "$RUNNER_TEMP/tests.done"
