#!/bin/bash
# four.sh <unpacked app> <answer of the real service>: the four cases at the same time
N=$3; B=$4
c() { "$(dirname "$0")/case.sh" "$1" "$N $2" 46 "case \"\$1\" in --version) $3;; --installation) $4;; esac" $5; }
c $1 "answers-at-once" "echo '$2'" "echo new" $((B+1)) &
c $1 "answers-after-15s" "sleep 15; echo '$2'" "echo new" $((B+2)) &
c $1 "never-answers" "echo \$\$ > @W@/pid; exec sleep 600" "echo new" $((B+3)) &
c $1 "installation-35s" "echo '$2'" "sleep 35; echo new" $((B+4)) &
wait
