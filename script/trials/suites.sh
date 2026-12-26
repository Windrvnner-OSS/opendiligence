#!/bin/bash
# Full test suites of the packages the clean-up touches, one after the other.
R=/home/user/opendiligence; L=/tmp/claude-0/s/702174507038/scratchpad/logs
for p in core server cli codemode schema protocol client; do
  [ -f $R/packages/$p/package.json ] || continue
  grep -q '"test"' $R/packages/$p/package.json || { echo "$p: no tests"; continue; }
  cd $R/packages/$p; start=$(date +%s); timeout 1500 bun run test > $L/suite-$p.log 2>&1; code=$?
  echo "$p: exit $code after $(( $(date +%s)-start ))s | $(grep -E '^\s*[0-9]+ (pass|fail)' $L/suite-$p.log | tr -s ' ' | tr '\n' ' ')"
done
