#!/usr/bin/env bash
# bait: see orphans.ts. tiny: runs one tiny suite through Turbo over and over for 12 minutes.
how=$1; log=$RUNNER_TEMP/tests.log; end=$((SECONDS + 720)); n=0
echo "HARDWARE turbo $(bun turbo --version | tr -d '\r')" >> "$log"
if [ "$how" = bait ]; then
  env -u BEAT_TOKEN bun .github/probe/orphans.ts "$log" >> "$log" 2>&1 || true
elif [ "${how%%-*}" = end ]; then
  # Ends one process of this throwaway machine on purpose, to see whether the machine is lost.
  sleep 60; powershell -NoProfile -NonInteractive -Command "Get-Process ${how#end-} | ForEach-Object { 'HARDWARE ending ' + \$_.Name + ' ' + \$_.Id; Stop-Process -Id \$_.Id -Force }" >> "$log" 2>&1 || true
  for n in $(seq 1 40); do echo "$(date -u +%T) RUN $n still here" >> "$log"; sleep 5; done
else
  while [ $SECONDS -lt $end ]; do
    n=$((n + 1)); [ $((n % 5)) = 1 ] && echo "$(date -u +%T) RUN $n $how" >> "$log"
    GITHUB_ACTIONS=false AGENT=0 env -u BEAT_TOKEN bun turbo test --force --filter=@opencode/legacy > "$RUNNER_TEMP/out.txt" 2>&1 || tail -2 "$RUNNER_TEMP/out.txt" >> "$log"
  done
  echo "$(date -u +%T) RUN $n $how, the last" >> "$log"
fi
touch "$RUNNER_TEMP/tests.done"
