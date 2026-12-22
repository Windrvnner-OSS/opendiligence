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
controls=(192.0.2.10)
if [ -d /proc/sys/net/ipv6 ]; then
  controls+=(2001:db8::10)
  sudo ip -n "$ns" -6 addr add 2001:db8::1/64 dev out nodad
  sudo ip -n "$ns" -6 route add default dev out
fi
sudo ip netns exec "$ns" nft -f - <<'EOF'
table inet egress {
  counter leaving {}
  counter dns {}
  set to4 { typeof ip daddr . th dport; flags dynamic; size 1024; }
  set to6 { typeof ip6 daddr . th dport; flags dynamic; size 1024; }
  chain output {
    type filter hook output priority 0; policy accept;
    meta l4proto { tcp, udp } th dport 53 counter name dns
    oifname "lo" accept
    # The kernel's own IPv6 housekeeping on the pair, sent with no program involved.
    icmpv6 type { mld-listener-report, mld-listener-done, mld2-listener-report, nd-router-solicit, nd-neighbor-solicit, nd-neighbor-advert } accept
    counter name leaving
    add @to4 { ip daddr . th dport }
    add @to6 { ip6 daddr . th dport }
  }
}
EOF

# Proxy settings are dropped: a proxy on loopback would hide where the command was trying to go.
# runuser drops root, not a second sudo: sudo looks up this machine's hostname, and where that needs DNS the
# packets were counted as the command's.
inside() {
  sudo -E ip netns exec "$ns" runuser -u "$(id -un)" -- env -u http_proxy -u https_proxy -u all_proxy \
    -u HTTP_PROXY -u HTTPS_PROXY -u ALL_PROXY "PATH=$PATH" "$@"
}
nft() { sudo ip netns exec "$ns" nft "$@"; }
count() { nft -j list counter inet egress "$1" | jq '.nftables[] | select(.counter) | .counter.packets'; }
reached() { nft -j list set inet egress "$1" | jq -r '.nftables[] | select(.set) | .set.elem[]?.concat | "\(.[0]) port \(.[1])"'; }
reset() { nft reset counters >/dev/null; nft flush set inet egress to4; nft flush set inet egress to6; }

# Show on every run that the counters see an attempt to leave and a lookup.
for address in "${controls[@]}"; do
  inside timeout 2 bash -c "exec 3<>/dev/tcp/$address/443" 2>/dev/null || true
  if [ "$(count leaving)" = 0 ]; then
    echo "::error::no-network: a control connection to $address was not counted" >&2
    exit 1
  fi
  reset
done
inside timeout 5 getent hosts control.example >/dev/null || true
if [ "$(count dns)" = 0 ]; then
  echo "::error::no-network: a control lookup was not counted" >&2
  exit 1
fi
reset

status=0
inside "$@" || status=$?
leaving=$(count leaving)
dns=$(count dns)
echo "no-network: $leaving packets left loopback, $dns DNS packets"
if [ "$leaving" != 0 ] || [ "$dns" != 0 ]; then
  echo "::error::The command tried to reach the network ($leaving packets left loopback, $dns DNS packets)" >&2
  { reached to4; reached to6; } | sed 's/^/  tried: /' >&2
  exit 1
fi
exit "$status"
