// SPDX-License-Identifier: Apache-2.0
// The kernel's rules for one machine with a network card, in the language of `nft`. Private addresses are never
// reachable, others only once the name server has allowed them, and all of it only while the machine has a lease.
import type { Slot } from "./slots.ts";
import type { TunnelServer } from "./tunnel.ts";

const PRIVATE_V4 = [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.168.0.0/16",
  "198.18.0.0/15",
  "224.0.0.0/4",
  "240.0.0.0/4",
].join(", ");
const PRIVATE_V6 = [
  "::1",
  "::/128",
  "::ffff:0:0/96",
  "fc00::/7",
  "fe80::/10",
  "fec0::/10",
  "ff00::/8",
  "64:ff9b::/96",
  "64:ff9b:1::/48",
  "2002::/16",
  "2001::/32",
].join(", ");

/** Inside the machine's network namespace. `out` leads on from there: to the host, or into a tunnel. */
export const machineRules = (
  { machineTable, tap, inner, guestIp, gatewayIp, hostIp }: Slot,
  out: string,
) => `table inet ${machineTable} {
  set allowed_v4 {
    type ipv4_addr
    flags timeout
  }
  set allowed_v6 {
    type ipv6_addr
    flags timeout
  }

  # Comes before what is already connected, too. A lease empties it, and its end fills it again.
  chain seal_gate {
    type filter hook forward priority -10; policy accept;
    counter drop
  }

  chain prerouting {
    type nat hook prerouting priority dstnat; policy accept;
    iifname "${tap}" ip saddr ${guestIp} ip daddr ${gatewayIp} udp dport 53 dnat ip to ${hostIp}:53
    iifname "${tap}" ip saddr ${guestIp} ip daddr ${gatewayIp} tcp dport 53 dnat ip to ${hostIp}:53
  }

  chain input {
    type filter hook input priority 0; policy drop;
    iifname "lo" accept
    ct state invalid drop
    ct state established,related accept
  }

  chain forward {
    type filter hook forward priority 0; policy drop;
    ct state invalid drop
    ct state established,related accept
    iifname "${tap}" ip saddr != ${guestIp} drop
    iifname "${tap}" oifname "${inner}" ip saddr ${guestIp} ip daddr ${hostIp} udp dport 53 accept
    iifname "${tap}" oifname "${inner}" ip saddr ${guestIp} ip daddr ${hostIp} tcp dport 53 accept
    udp dport { 53, 853 } drop
    tcp dport { 53, 853 } drop
    ip daddr { ${PRIVATE_V4} } counter drop
    ip6 daddr { ${PRIVATE_V6} } counter drop
    iifname "${tap}" oifname "${out}" ip saddr ${guestIp} ip daddr @allowed_v4 tcp dport { 80, 443 } accept
    iifname "${tap}" oifname "${out}" ip saddr ${guestIp} ip daddr @allowed_v4 udp dport 443 accept
    iifname "${tap}" oifname "${out}" ip6 daddr @allowed_v6 tcp dport { 80, 443 } accept
    iifname "${tap}" oifname "${out}" ip6 daddr @allowed_v6 udp dport 443 accept
  }

  chain postrouting {
    type nat hook postrouting priority srcnat; policy accept;
    oifname "${inner}" ip daddr ${hostIp} udp dport 53 masquerade
    oifname "${inner}" ip daddr ${hostIp} tcp dport 53 masquerade
    oifname "${out}" masquerade
  }
}
`;

/** What may pass to the server of a tunnel. A SOCKS proxy relays UDP from a port it picks. */
const portsOf = ({ port, isUdpOnly }: TunnelServer) =>
  isUdpOnly ? [`udp dport ${port}`] : [`tcp dport ${port}`, `udp dport ${port}`, "udp dport 1024-65535"];

/** On the host: this machine's packets go out to the internet, or to the server of its tunnel, and nowhere else. */
export function hostRules({ hostTable, outer, innerIp, hostIp }: Slot, server?: TunnelServer): string {
  const from = `iifname "${outer}" ip saddr ${innerIp}`;
  const to = `oifname "${outer}" ip daddr ${innerIp}`;
  const passes = server ? portsOf(server).map((ports) => `ip daddr ${server.ip} ${ports}`) : [];
  const accepted = passes.map((pass) => `${from} ${pass} accept`).join("\n    ");
  return `table inet ${hostTable} {
  chain input {
    type filter hook input priority -5; policy accept;
    iifname "${outer}" ct state invalid drop
    iifname "${outer}" ct state established,related accept
    ${from} ip daddr ${hostIp} udp dport 53 accept
    ${from} ip daddr ${hostIp} tcp dport 53 accept
    ${server?.ip === hostIp ? accepted : ""}
    iifname "${outer}" drop
  }

  chain forward {
    type filter hook forward priority -5; policy accept;
    iifname "${outer}" ip saddr != ${innerIp} drop
    ${
      server
        ? accepted
        : `iifname "${outer}" ip daddr { ${PRIVATE_V4} } drop
    iifname "${outer}" ip6 daddr { ${PRIVATE_V6} } drop
    ${from} accept`
    }
    ${to} ${server ? `ip saddr ${server.ip} ` : ""}ct state established,related accept
    iifname "${outer}" drop
    oifname "${outer}" drop
  }

  chain postrouting {
    type nat hook postrouting priority srcnat; policy accept;
    ${(server ? passes : [""]).map((pass) => `ip saddr ${innerIp} ${pass} oifname != "${outer}" masquerade`).join("\n    ")}
  }
}
`;
}

/**
 * On hosts whose own `ip filter` table drops what it does not know (UFW, Docker), an accept in another table does
 * not help. These go in front there, marked with the name of the machine's namespace.
 */
export function filterRules(filter: string, slot: Slot, server?: TunnelServer): string {
  const { netns, outer, innerIp, hostIp } = slot;
  const isDropping = (chain: string) =>
    new RegExp(`chain\\s+${chain}\\s*\\{[^}]*policy\\s+drop`, "is").test(filter);
  const from = `iifname "${outer}" ip saddr ${innerIp}`;
  const to = `oifname "${outer}" ip daddr ${innerIp} ct state established,related`;
  const passes = server ? portsOf(server).map((ports) => `${from} ip daddr ${server.ip} ${ports}`) : [];
  const input = ["udp", "tcp"].map((protocol) => `${from} ip daddr ${hostIp} ${protocol} dport 53`);
  if (server?.ip === hostIp) input.push(...passes);
  const forward = server ? [...passes, `ip saddr ${server.ip} ${to}`] : [from, to];
  return Object.entries({ INPUT: input, FORWARD: forward })
    .filter(([chain]) => isDropping(chain))
    .flatMap(([chain, matches]) =>
      matches.map((match) => `insert rule ip filter ${chain} ${match} accept comment "${netns}"\n`),
    )
    .join("");
}

/** The handles of the rules above, in `nft -a list table ip filter`. */
export function markedRules(filter: string, { netns }: Slot): string[] {
  const rules: string[] = [];
  let chain = "";
  for (const line of filter.split("\n")) {
    chain = /^\s*chain\s+(\S+)/.exec(line)?.[1] ?? chain;
    const handle = line.includes(`comment "${netns}"`) && /# handle (\d+)/.exec(line)?.[1];
    if (handle) rules.push(`${chain} handle ${handle}`);
  }
  return rules;
}

/** Lets these addresses through for a while. */
export function allowRules({ machineTable }: Slot, addresses: readonly string[], ttlSeconds: number): string {
  const [v4, v6] = [false, true].map((isV6) => addresses.filter((address) => address.includes(":") === isV6));
  return Object.entries({ allowed_v4: v4, allowed_v6: v6 })
    .filter(([, some]) => some?.length)
    .map(([set, some = []]) => {
      const elements = some.map((address) => `${address} timeout ${ttlSeconds}s`).join(", ");
      return `add element inet ${machineTable} ${set} { ${elements} }\n`;
    })
    .join("");
}

export const openRules = ({ machineTable }: Slot) => `flush chain inet ${machineTable} seal_gate\n`;
export const shutRules = ({ machineTable }: Slot) => `flush chain inet ${machineTable} seal_gate
add rule inet ${machineTable} seal_gate counter drop
flush set inet ${machineTable} allowed_v4
flush set inet ${machineTable} allowed_v6
`;
