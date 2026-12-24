#!/usr/bin/env bash
# Runs as odN inside dbus-run-session: keyring, WM, provider, then app; keeps bus address in ~/env
set -u
printf 'fixture' | gnome-keyring-daemon --unlock --components=secrets >/dev/null 2>&1
gnome-keyring-daemon --start --components=secrets >/dev/null 2>&1
echo "export DISPLAY=$DISPLAY HOME=$HOME XDG_RUNTIME_DIR=$XDG_RUNTIME_DIR DBUS_SESSION_BUS_ADDRESS=$DBUS_SESSION_BUS_ADDRESS PATH=$PATH LANG=C.UTF-8 USER=$USER" > $HOME/env
openbox >/dev/null 2>&1 &
exec sleep infinity
