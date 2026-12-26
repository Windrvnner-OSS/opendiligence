#!/bin/bash
# case.sh <unpacked app> <name> <longest wait in s> <stand-in body>: starts the real app with a stand-in service and says when a dialog comes
root=$1; name=$2; most=$3; body=$4; W=$(mktemp -d "$(cd "$(dirname "$0")" && pwd)/run.${name// /-}.XXXX"); mkdir -p $W/home $W/bin $W/run $W/app/usr; chmod 700 $W/run
cp -al $root/usr/bin $W/app/usr/bin; mkdir -p $W/app/usr/share/opendiligence; for f in $root/usr/share/opendiligence/*; do [ $(basename $f) = opencode-cli ] || ln -s $f $W/app/usr/share/opendiligence/; done
printf "#!/bin/sh\n%s\n" "${body//@W@/$W}" > $W/app/usr/share/opendiligence/opencode-cli; chmod +x $W/app/usr/share/opendiligence/opencode-cli
for d in zenity kdialog; do printf '#!/bin/sh\necho "$(date +%%s.%%N) %s $*" >> %s/dialog.txt\nexit 1\n' $d $W > $W/bin/$d; chmod +x $W/bin/$d; done
D=$5; Xvfb :$D -screen 0 1280x900x24 -nolisten tcp > $W/x.txt 2>&1 & X=$!
for i in $(seq 100); do [ -S /tmp/.X11-unix/X$D ] && break; sleep 0.1; done
T=$(date +%s.%N)
env -i HOME=$W/home PATH=$W/bin:/usr/bin:/bin XDG_RUNTIME_DIR=$W/run LANG=C.UTF-8 DISPLAY=:$D setsid timeout -k 2 $most $W/app/usr/bin/opendiligence --live > $W/out.txt 2>&1; code=$?
E=$(date +%s.%N); left=0; [ -f $W/pid ] && [ -d /proc/$(cat $W/pid) ] && left=1
if [ -f $W/dialog.txt ]; then read at text < $W/dialog.txt; printf '%s: dialog after %.1f s | %s\n' "$name" $(echo "$at - $T" | bc) "$(echo "$text" | cut -c1-260)"; else printf '%s: NO dialog, ended after %.1f s (code %s) %s\n' "$name" $(echo "$E - $T" | bc) $code "$(tail -c 200 $W/out.txt | tr '\n' ' ')"; fi
[ $left = 1 ] && { echo "$name: the service process is still running"; kill $(cat $W/pid); } || echo "$name: no service process left"
kill $X 2>/dev/null; wait 2>/dev/null; true
