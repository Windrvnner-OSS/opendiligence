#!/usr/bin/env bash
# bait: see orphans.ts. tiny: runs one tiny suite through Turbo over and over for 12 minutes.
how=$1; log=$RUNNER_TEMP/tests.log; end=$((SECONDS + 720)); n=0
echo "HARDWARE turbo $(bun turbo --version | tr -d '\r')" >> "$log"
if [ "$how" = bait ]; then
  env -u BEAT_TOKEN bun .github/probe/orphans.ts "$log" >> "$log" 2>&1 || true
else
  while [ $SECONDS -lt $end ]; do
    n=$((n + 1)); [ $((n % 5)) = 1 ] && echo "$(date -u +%T) RUN $n $how" >> "$log"
    GITHUB_ACTIONS=false AGENT=0 env -u BEAT_TOKEN bun turbo test --force --filter=@opencode/legacy > "$RUNNER_TEMP/out.txt" 2>&1 || tail -2 "$RUNNER_TEMP/out.txt" >> "$log"
  done
  echo "$(date -u +%T) RUN $n $how, the last" >> "$log"
fi
touch "$RUNNER_TEMP/tests.done"
