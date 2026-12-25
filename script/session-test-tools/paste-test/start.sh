S=/tmp/claude-0/s/065554040660/scratchpad; H=$S/pt/home; rm -rf $H $S/pt/run; mkdir -p $H; mkdir -m 700 $S/pt/run
exec env -i PATH="$PATH" HOME=$H TERM=dumb XDG_RUNTIME_DIR=$S/pt/run DISPLAY=:77 OD_DISPOSABLE_CREDENTIAL_STORE=1 dbus-run-session -- bash --norc -c '
 head -c 32 /dev/urandom | base64 | gnome-keyring-daemon --unlock --components=secrets >/dev/null
 gnome-keyring-daemon --start --components=secrets; echo "$DBUS_SESSION_BUS_ADDRESS" > $HOME/dbus; sleep 1
 python3 -B '$S'/pt/ui.py'
