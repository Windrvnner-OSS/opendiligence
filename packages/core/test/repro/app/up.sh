#!/bin/bash
# Starts the packaged Linux app on display :105 with a local stand-in provider. Usage: up.sh <unpacked .deb> <work folder>
# Stop it with: touch <work folder>/stop
set -eu
here=$(cd "$(dirname "$0")" && pwd)
export APP_ROOT=$(realpath "$1"); mkdir -p "$2"; export WORK=$(realpath "$2") HERE=$here
rm -rf "$WORK"/{stop,h0,rt,home,deal,outside}
mkdir -p "$WORK"/{h0,rt,outside} "$WORK"/deal/{VDR,Financials}; chmod 700 "$WORK/rt"
cp "$here"/../office/p*.xlsx "$WORK/deal/Financials/"
printf 'Term one\nFee is 2 percent\n' > "$WORK/deal/VDR/Fees.txt"
python3 "$here/../make_pdfs.py" "$WORK/outside"; cp "$WORK/outside/v1.pdf" "$WORK/deal/VDR/Terms.pdf"
ln -s "$WORK/outside" "$WORK/deal/Legal"; ln -s "$WORK/outside" "$WORK/deal/VDR/Legal"
export HOME=$WORK/h0 XDG_RUNTIME_DIR=$WORK/rt
drop=(); [ "$(id -u)" = 0 ] && drop=(setpriv --bounding-set -dac_override,-dac_read_search --inh-caps -all)
exec dbus-run-session -- xvfb-run -n 105 -f "$WORK/xauth" -s '-screen 0 1440x900x24' bash -c '
head -c 32 /dev/urandom | base64 | gnome-keyring-daemon --unlock --components=secrets >/dev/null
gnome-keyring-daemon --start --components=secrets >/dev/null
exec "$@" python3 -B "$HERE/harness.py"' -- "${drop[@]}"
