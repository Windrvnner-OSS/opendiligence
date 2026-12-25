#!/bin/bash
# x.sh <picture> [xdotool args...]
S=/tmp/claude-0/s/551223233298/scratchpad; export XAUTHORITY=$S/app3/xauth DISPLAY=:105; p=$1; shift; [ $# -gt 0 ] && xdotool "$@"; sleep ${W:-2}; import -window root $S/r3/$p.png
