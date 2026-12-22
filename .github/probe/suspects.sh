#!/usr/bin/env bash
# Repeats one suspected cause for 15 minutes, to see which one loses machines.
group=$1; log=$RUNNER_TEMP/tests.log; end=$((SECONDS + 900)); : > "$log"; n=0
service() { powershell -NoProfile -NonInteractive -Command "$1" >> "$log" 2>&1 || true; }
[ "$group" = both ] && service "Set-Service StorSvc -StartupType Disabled; Stop-Service StorSvc -Force"
while [ $SECONDS -lt $end ]; do
  n=$((n + 1)); echo "$(date -u +%T) RUN $n $group" >> "$log"
  if [ "$group" = service ]; then
    service "Set-Service StorSvc -StartupType Manual; Start-Service StorSvc; Start-Sleep 5; Set-Service StorSvc -StartupType Disabled; Stop-Service StorSvc -Force; (Get-Service StorSvc).Status"
    sleep 15
  else
    GITHUB_ACTIONS=false AGENT=0 env -u BEAT_TOKEN bun turbo test --concurrency=3 --continue --force --filter='!@opencode/core' --filter='!@opencode/cli' --filter='!@opencode/tui' --filter='!@opencode/sdk' 2>&1 | grep -aE '^\(fail\)|^Ran |Tasks:|Time:' | tr -d '\r' >> "$log" || true
  fi
done
touch "$RUNNER_TEMP/tests.done"
