#!/usr/bin/env bash
set -euo pipefail

NS="${BJ_NS:-bj-sess-1}"
VETH_H="${BJ_VETH_H:-veth-bj-h}"
VETH_S="${BJ_VETH_S:-veth-bj-s}"
TRAP_IF="${BJ_TRAP_IF:-bj-trap0}"
HOST_IP="10.200.1.1"
SESS_IP="10.200.1.2"
TRAP_IP="10.200.99.1"
RELAY_PORT="${BJ_RELAY_PORT:-18080}"

cmd="${1:-}"
case "$cmd" in
  up)
    ip netns del "$NS" 2>/dev/null || true
    ip link del "$VETH_H" 2>/dev/null || true
    ip link del "$TRAP_IF" 2>/dev/null || true
    nft delete table inet belljar_host_guard 2>/dev/null || true

    ip netns add "$NS"
    ip link add "$VETH_H" type veth peer name "$VETH_S"
    ip link set "$VETH_S" netns "$NS"

    ip addr add "${HOST_IP}/30" dev "$VETH_H"
    ip link set "$VETH_H" up

    ip link add "$TRAP_IF" type dummy
    ip addr add "${TRAP_IP}/32" dev "$TRAP_IF"
    ip link set "$TRAP_IF" up

    sysctl -qw net.ipv4.ip_forward=1
    sysctl -qw "net.ipv4.conf.${VETH_H}.rp_filter=0"
    sysctl -qw net.ipv4.conf.all.rp_filter=0

    ip netns exec "$NS" ip link set lo up
    ip netns exec "$NS" ip addr add "${SESS_IP}/30" dev "$VETH_S"
    ip netns exec "$NS" ip link set "$VETH_S" up
    ip netns exec "$NS" ip route add default via "$HOST_IP" dev "$VETH_S"
    echo "netns=$NS host_ip=$HOST_IP sess_ip=$SESS_IP trap_ip=$TRAP_IP relay_port=$RELAY_PORT"
    ;;

  confine)
    ip netns exec "$NS" nft delete table inet belljar_sess 2>/dev/null || true
    nft delete table inet belljar_host_guard 2>/dev/null || true

    ip netns exec "$NS" nft -f - <<EOF
table inet belljar_sess {
  chain output {
    type filter hook output priority 0; policy drop;
    oifname "lo" accept
    ct state established,related accept
    ip daddr ${HOST_IP} tcp dport ${RELAY_PORT} counter accept
    meta l4proto udp counter drop
    meta l4proto tcp counter drop
    counter drop
  }
  chain input {
    type filter hook input priority 0; policy drop;
    iifname "lo" accept
    ct state established,related accept
    counter drop
  }
}
EOF

    nft -f - <<EOF
table inet belljar_host_guard {
  chain input {
    type filter hook input priority 0; policy accept;
    iifname "${VETH_H}" ip daddr ${HOST_IP} tcp dport ${RELAY_PORT} counter accept
    iifname "${VETH_H}" ct state established,related accept
    iifname "${VETH_H}" counter drop
  }
  chain forward {
    type filter hook forward priority 0; policy accept;
    iifname "${VETH_H}" counter drop
  }
}
EOF
    echo "confined=true"
    ;;

  unconfine)
    ip netns exec "$NS" nft delete table inet belljar_sess 2>/dev/null || true
    nft delete table inet belljar_host_guard 2>/dev/null || true
    echo "confined=false"
    ;;

  counters)
    echo "=== netns $NS nft ==="
    ip netns exec "$NS" nft list table inet belljar_sess 2>/dev/null || echo "(none)"
    echo "=== host guard nft ==="
    nft list table inet belljar_host_guard 2>/dev/null || echo "(none)"
    ;;

  down)
    nft delete table inet belljar_host_guard 2>/dev/null || true
    ip netns del "$NS" 2>/dev/null || true
    ip link del "$VETH_H" 2>/dev/null || true
    ip link del "$TRAP_IF" 2>/dev/null || true
    echo "down=true"
    ;;

  *)
    echo "usage: $0 up|confine|unconfine|counters|down" >&2
    exit 1
    ;;
esac
