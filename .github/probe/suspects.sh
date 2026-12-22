#!/usr/bin/env bash
# Starts Turbo over and over for 12 minutes: only planning and hashing, or also running one tiny suite.
how=$1; log=$RUNNER_TEMP/tests.log; end=$((SECONDS + 720)); n=0
while [ $SECONDS -lt $end ]; do
  n=$((n + 1)); [ $((n % 5)) = 1 ] && echo "$(date -u +%T) RUN $n $how" >> "$log"
  if [ "$how" = plan ]; then env -u BEAT_TOKEN bun turbo test --dry=json > "$RUNNER_TEMP/out.txt" 2>&1 || tail -2 "$RUNNER_TEMP/out.txt" >> "$log"
  else GITHUB_ACTIONS=false AGENT=0 env -u BEAT_TOKEN bun turbo test --force --filter=@opencode/legacy > "$RUNNER_TEMP/out.txt" 2>&1 || tail -2 "$RUNNER_TEMP/out.txt" >> "$log"; fi
done
echo "$(date -u +%T) RUN $n $how, the last" >> "$log"
touch "$RUNNER_TEMP/tests.done"
