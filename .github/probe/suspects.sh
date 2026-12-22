#!/usr/bin/env bash
# Repeats the small suites, the server's and ai's together for 15 minutes, with a given number at once.
at_once=$1; log=$RUNNER_TEMP/tests.log; end=$((SECONDS + 900)); n=0
while [ $SECONDS -lt $end ]; do
  n=$((n + 1)); echo "$(date -u +%T) RUN $n" >> "$log"
  GITHUB_ACTIONS=false AGENT=0 env -u BEAT_TOKEN bun turbo test --concurrency="$at_once" --continue --force --filter='!@opencode/core' --filter='!@opencode/cli' --filter='!@opencode/tui' --filter='!@opencode/sdk' 2>&1 | grep -aE '^\(fail\)|Tasks:|Time:' | tr -d '\r' >> "$log" || true
done
touch "$RUNNER_TEMP/tests.done"
