#!/usr/bin/env bash
# Runs a command where only loopback is reachable, and fails if it tries to leave the machine.
# Usage: script/no-network.sh <command...>  (Linux, needs passwordless sudo)
#
# The namespace routes everything else into a veth pair that goes nowhere, so an attempt to leave
# is still sent and counted rather than refused before a packet exists. DNS packets are counted on
# every interface, because the system resolver may listen on loopback (127.0.0.53).
set -euo pipefail

command -v nft >/dev/null || sudo apt-get install -y --no-install-recommends nftables >/dev/null
ns="no-network-$$"
sudo ip netns add "$ns"
trap 'sudo ip netns delete "$ns"' EXIT
sudo ip -n "$ns" link set lo up
sudo ip -n "$ns" link add out type veth peer name sink
sudo ip -n "$ns" link set sink up
sudo ip -n "$ns" link set out up
sudo ip -n "$ns" addr add 192.0.2.1/24 dev out
sudo ip -n "$ns" route add default dev out
if [ -d /proc/sys/net/ipv6 ]; then
  sudo ip -n "$ns" -6 addr add 2001:db8::1/64 dev out nodad
  sudo ip -n "$ns" -6 route add default dev out
fi
sudo ip netns exec "$ns" nft -f - <<'EOF'
table inet egress {
  counter leaving {}
  counter dns {}
  chain output {
    type filter hook output priority 0; policy accept;
    meta l4proto { tcp, udp } th dport 53 counter name dns
    oifname != "lo" counter name leaving
  }
}
EOF

# Proxy settings are dropped: a proxy on loopback would hide where the command was trying to go.
inside() {
  sudo -E ip netns exec "$ns" sudo -E -u "$(id -un)" env -u http_proxy -u https_proxy -u all_proxy \
    -u HTTP_PROXY -u HTTPS_PROXY -u ALL_PROXY "PATH=$PATH" "$@"
}
count() { sudo ip netns exec "$ns" nft -j list counter inet egress "$1" | jq '.nftables[] | select(.counter) | .counter.packets'; }

# Show on every run that the counters see an attempt to leave and a lookup.
inside timeout 2 bash -c 'exec 3<>/dev/tcp/192.0.2.10/443' 2>/dev/null || true
inside timeout 5 getent hosts control.example >/dev/null || true
if [ "$(count leaving)" = 0 ] || [ "$(count dns)" = 0 ]; then
  echo "::error::no-network: control traffic was not counted" >&2
  exit 1
fi
sudo ip netns exec "$ns" nft reset counters >/dev/null

status=0
inside "$@" || status=$?
leaving=$(count leaving)
dns=$(count dns)
echo "no-network: $leaving packets left loopback, $dns DNS packets"
if [ "$leaving" != 0 ] || [ "$dns" != 0 ]; then
  echo "::error::The command tried to reach the network ($leaving packets left loopback, $dns DNS packets)" >&2
  exit 1
fi
exit "$status"
