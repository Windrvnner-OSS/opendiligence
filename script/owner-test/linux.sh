#!/usr/bin/env bash
set -euo pipefail
case "${1:-}" in
  setup)
    sudo apt-get update
    sudo apt-get install -y --no-install-recommends clang cmake pkg-config nasm binutils zstd jq \
      libfontconfig1-dev libxkbcommon-dev libwayland-dev libx11-dev libx11-xcb1 libatomic1 libxcb1-dev libdbus-1-dev \
      libudev-dev libssl-dev libasound2-dev desktop-file-utils xvfb xauth x11-utils acl gnome-keyring libsecret-1-0 \
      dbus-x11 zenity libnss3 libgbm1 libatk-bridge2.0-0t64 strace
    ;;
  run)
    shift
    exec dbus-run-session -- xvfb-run -a -s '-screen 0 1280x900x24' bash -euc '
      head -c 32 /dev/urandom | base64 | gnome-keyring-daemon --unlock --components=secrets >/dev/null
      gnome-keyring-daemon --start --components=secrets >/dev/null
      exec "$@"
    ' -- "$@"
    ;;
  *) exit 2 ;;
esac
