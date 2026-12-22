import net from "node:net";
import { isLoopbackIp, isPrivateOrReservedIp } from "@belljar/contracts";
import { underlayPeerPortMatches } from "./host-filter.ts";
import * as Netns from "./netns-types.ts";

function assertSafeIdentifier(value: string, label: string): string {
  if (!/^[a-zA-Z0-9_-]{1,32}$/.test(value)) {
    throw new Error(`Invalid ${label}: "${value}"`);
  }
  return value;
}

function assertIpv4(ip: string, label: string): string {
  if (net.isIP(ip) !== 4) {
    throw new Error(`Invalid IPv4 ${label}: "${ip}"`);
  }
  return ip;
}

export function assertPort(port: number, label: string): number {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new RangeError(`Invalid ${label}: ${port}`);
  }
  return port;
}

/** Runs `ip netns exec <netnsName> <args...>`; `stdin` is piped (never argv) when given. */
export function netnsExec(
  adapter: Netns.NetnsSystemAdapter,
  netnsName: string,
  args: readonly string[],
  stdin?: string,
): Promise<{ stdout: string; stderr: string }> {
  const invocation: Netns.NetnsCommandInvocation = {
    command: "ip",
    args: ["netns", "exec", netnsName, ...args],
    ...(stdin !== undefined ? { stdin } : {}),
  };
  return adapter.exec(invocation);
}

/**
 * Generates a pure, fail-closed `nftables` ruleset for a single per-VM Linux `netns`.
 *
 * Security invariants enforced by the generated ruleset:
 * 1. `chain seal_gate` at `priority -10` runs BEFORE `chain forward` (and BEFORE `ct state established,related accept`)
 *    so `seal()` revokes ALL active and new guest flows immediately in kernel space.
 * 2. `policy drop` on both `input` and `forward` chains.
 * 3. Guest DNS (`<gatewayIp>:53`) is DNAT'd in `prerouting` to host veth `<transitHostIp>:<dnsPort>`,
 *    masqueraded on `pvn<slot>` so replies route cleanly back to `ptap<slot>`, and explicitly accepted in `forward`;
 *    ALL other TCP/UDP port `53` and `853` destinations are DROPPED.
 * 4. Unconditionally drops every private, loopback, CGNAT, link-local, cloud metadata,
 *    multicast, reserved, NAT64, 6to4, and Teredo CIDR before any accept rule.
 * 5. Allows outbound guest forwarding ONLY to `@allowed_v4` / `@allowed_v6` strictly on
 *    `tcp dport { 80, 443 }` and `udp dport 443` (HTTP/1.1, HTTP/2, HTTP/3 QUIC, never arbitrary ports).
 */
export function buildNetnsNftablesRuleset(config: Netns.NetnsNftablesRulesetConfig): string {
  if (!Number.isInteger(config.slot) || config.slot < 0 || config.slot >= Netns.MAX_NETNS_SLOTS) {
    throw new RangeError(`Invalid nftables slot: ${config.slot}`);
  }
  const defaults = Netns.allocateNetnsSlotSubnet(config.slot);
  const tableName = assertSafeIdentifier(config.tableName ?? defaults.nftTableName, "nft table name");
  const tapName = assertSafeIdentifier(config.tapName, "TAP interface name");
  const gatewayIp = assertIpv4(config.gatewayIp, "gatewayIp");
  const guestIp = assertIpv4(config.guestIp, "guestIp");
  const transitHostIp = assertIpv4(config.transitHostIp ?? defaults.transitHostIp, "transitHostIp");
  const vethNetnsName = assertSafeIdentifier(config.vethNetnsName ?? defaults.vethNetnsName, "vethNetnsName");
  const dnsPort = assertPort(config.dnsPort ?? 53, "dnsPort");
  const upstreamIf = config.upstreamInterface
    ? assertSafeIdentifier(config.upstreamInterface, "upstream interface")
    : undefined;
  const setTimeout = Math.max(10, Math.min(3600, Math.floor(config.setTimeoutSeconds ?? 300)));

  const outMatch = upstreamIf ? ` oifname "${upstreamIf}"` : "";

  const lines: string[] = [
    `table inet ${tableName} {`,
    "  set allowed_v4 {",
    "    type ipv4_addr",
    "    flags timeout",
    `    timeout ${setTimeout}s`,
    "  }",
    "",
    "  set allowed_v6 {",
    "    type ipv6_addr",
    "    flags timeout",
    `    timeout ${setTimeout}s`,
    "  }",
    "",
    "  chain seal_gate {",
    "    type filter hook forward priority -10; policy accept;",
    ...(config.startSealed ? ["    counter drop"] : []),
    "  }",
    "",
    "  chain prerouting {",
    "    type nat hook prerouting priority dstnat; policy accept;",
    `    iifname "${tapName}" ip saddr ${guestIp} ip daddr ${gatewayIp} udp dport 53 dnat ip to ${transitHostIp}:${dnsPort}`,
    `    iifname "${tapName}" ip saddr ${guestIp} ip daddr ${gatewayIp} tcp dport 53 dnat ip to ${transitHostIp}:${dnsPort}`,
    "  }",
    "",
    "  chain input {",
    "    type filter hook input priority 0; policy drop;",
    '    iifname "lo" accept',
    "    ct state invalid drop",
    "    ct state established,related accept",
    "    udp dport { 53, 853 } drop",
    "    tcp dport { 53, 853 } drop",
    "  }",
    "",
    "  chain forward {",
    "    type filter hook forward priority 0; policy drop;",
    "    ct state invalid drop",
    "    ct state established,related accept",
    `    iifname "${tapName}" ip saddr != ${guestIp} drop`,
    `    iifname "${tapName}" oifname "${vethNetnsName}" ip saddr ${guestIp} ip daddr ${transitHostIp} udp dport ${dnsPort} accept`,
    `    iifname "${tapName}" oifname "${vethNetnsName}" ip saddr ${guestIp} ip daddr ${transitHostIp} tcp dport ${dnsPort} accept`,
    "    udp dport { 53, 853 } drop",
    "    tcp dport { 53, 853 } drop",
    `    ip daddr { ${Netns.PRIVATE_RESERVED_IPV4_CIDRS.join(", ")} } counter drop`,
    `    ip6 daddr { ${Netns.PRIVATE_RESERVED_IPV6_CIDRS.join(", ")} } counter drop`,
    `    iifname "${tapName}"${outMatch} ip saddr ${guestIp} ip daddr @allowed_v4 tcp dport { 80, 443 } accept`,
    `    iifname "${tapName}"${outMatch} ip saddr ${guestIp} ip daddr @allowed_v4 udp dport 443 accept`,
    `    iifname "${tapName}"${outMatch} ip6 daddr @allowed_v6 tcp dport { 80, 443 } accept`,
    `    iifname "${tapName}"${outMatch} ip6 daddr @allowed_v6 udp dport 443 accept`,
    "  }",
    "",
    "  chain postrouting {",
    "    type nat hook postrouting priority srcnat; policy accept;",
  ];

  if (config.enableMasquerade && upstreamIf === vethNetnsName) {
    lines.push(`    oifname "${vethNetnsName}" masquerade`);
  } else {
    lines.push(
      `    oifname "${vethNetnsName}" ip daddr ${transitHostIp} udp dport ${dnsPort} masquerade`,
      `    oifname "${vethNetnsName}" ip daddr ${transitHostIp} tcp dport ${dnsPort} masquerade`,
    );
    if (config.enableMasquerade && upstreamIf) {
      lines.push(`    oifname "${upstreamIf}" masquerade`);
    }
  }

  lines.push("  }", "}", "");
  return lines.join("\n");
}

/**
 * Generates an atomic per-slot host `nftables` table (`table inet belljar_host_<slot>`)
 * that wires host underlay forwarding + masquerade ONLY for this slot's `pvh<slot>` link
 * without disturbing other slots or unrelated host firewall rules.
 */
export function buildHostUnderlayNftablesRuleset(config: Netns.HostUnderlayNftablesConfig): string {
  if (!Number.isInteger(config.slot) || config.slot < 0 || config.slot >= Netns.MAX_NETNS_SLOTS) {
    throw new RangeError(`Invalid host nftables slot: ${config.slot}`);
  }
  const tableName = assertSafeIdentifier(
    config.tableName ?? `belljar_host_${config.slot}`,
    "host nft table name",
  );
  const vethHostName = assertSafeIdentifier(config.vethHostName, "vethHostName");
  const transitHostIp = assertIpv4(config.transitHostIp, "transitHostIp");
  const transitNetnsIp = assertIpv4(config.transitNetnsIp, "transitNetnsIp");
  const dnsPort = assertPort(config.dnsPort ?? 53, "dnsPort");
  const hostOutIf = config.hostOutInterface
    ? assertSafeIdentifier(config.hostOutInterface, "hostOutInterface")
    : undefined;
  const fromNetns = `iifname "${vethHostName}" ip saddr ${transitNetnsIp}`;

  const inputLines: string[] = [
    "  chain input {",
    "    type filter hook input priority -5; policy accept;",
    `    iifname "${vethHostName}" ct state invalid drop`,
    `    iifname "${vethHostName}" ct state established,related accept`,
    `    ${fromNetns} ip daddr ${transitHostIp} udp dport ${dnsPort} accept`,
    `    ${fromNetns} ip daddr ${transitHostIp} tcp dport ${dnsPort} accept`,
  ];

  const forwardLines: string[] = [
    "  chain forward {",
    "    type filter hook forward priority -5; policy accept;",
    `    iifname "${vethHostName}" ip saddr != ${transitNetnsIp} drop`,
  ];

  const postroutingLines: string[] = [
    "  chain postrouting {",
    "    type nat hook postrouting priority srcnat; policy accept;",
  ];

  if (config.mode === "direct_nat") {
    forwardLines.push(
      `    iifname "${vethHostName}" ip daddr { ${Netns.PRIVATE_RESERVED_IPV4_CIDRS.join(", ")} } drop`,
      `    iifname "${vethHostName}" ip6 daddr { ${Netns.PRIVATE_RESERVED_IPV6_CIDRS.join(", ")} } drop`,
      hostOutIf
        ? `    iifname "${vethHostName}" oifname "${hostOutIf}" ip saddr ${transitNetnsIp} accept`
        : `    ${fromNetns} accept`,
      `    oifname "${vethHostName}" ip daddr ${transitNetnsIp} ct state established,related accept`,
    );
    postroutingLines.push(
      hostOutIf
        ? `    ip saddr ${transitNetnsIp} oifname "${hostOutIf}" masquerade`
        : `    ip saddr ${transitNetnsIp} oifname != "${vethHostName}" masquerade`,
    );
  } else {
    const peer = config.underlayPeer;
    if (!peer) {
      throw new Error(`underlayPeer is required for host nftables ruleset in ${config.mode} mode`);
    }
    const peerIp = assertIpv4(peer.ip, "underlayPeer.ip");
    const ports = underlayPeerPortMatches(peer, assertPort(peer.port, "underlayPeer.port"));
    const peerAccepts = ports.map((p) => `    ${fromNetns} ip daddr ${peerIp} ${p} accept`);
    if (peerIp === transitHostIp) inputLines.push(...peerAccepts);
    forwardLines.push(
      ...peerAccepts,
      peer.protocol === "udp"
        ? `    oifname "${vethHostName}" ip saddr ${peerIp} ip daddr ${transitNetnsIp} udp sport ${peer.port} ct state established,related accept`
        : `    oifname "${vethHostName}" ip saddr ${peerIp} ip daddr ${transitNetnsIp} ct state established,related accept`,
    );
    postroutingLines.push(
      ...ports.map(
        (p) =>
          `    ip saddr ${transitNetnsIp} ip daddr ${peerIp} ${p} oifname != "${vethHostName}" masquerade`,
      ),
    );
  }

  inputLines.push(`    iifname "${vethHostName}" drop`, "  }");
  forwardLines.push(`    iifname "${vethHostName}" drop`, `    oifname "${vethHostName}" drop`, "  }");
  postroutingLines.push("  }");

  return [
    `table inet ${tableName} {`,
    ...inputLines,
    "",
    ...forwardLines,
    "",
    ...postroutingLines,
    "}",
    "",
  ].join("\n");
}

/**
 * Builds an atomic `nft -f <file>` batch inserting validated public IPs into
 * `@allowed_v4` and `@allowed_v6` with explicit per-element timeouts.
 * Refuses any private, reserved, loopback, or malformed IP.
 */
export function buildNftAllowIpsBatch(tableName: string, ips: readonly string[], ttlSeconds: number): string {
  const safeTable = assertSafeIdentifier(tableName, "nft table name");
  const safeTtl = Math.max(10, Math.min(3600, Math.floor(ttlSeconds)));
  const v4: string[] = [];
  const v6: string[] = [];

  for (const raw of ips) {
    const ip = raw.trim();
    const family = net.isIP(ip);
    if (family === 0) {
      throw new Error(`Refusing non-IP address for nftables set: "${ip}"`);
    }
    if (isPrivateOrReservedIp(ip) || isLoopbackIp(ip)) {
      throw new Error(`Refusing private/reserved IP for nftables set: "${ip}"`);
    }
    if (family === 4) {
      v4.push(`${ip} timeout ${safeTtl}s`);
    } else {
      v6.push(`${ip} timeout ${safeTtl}s`);
    }
  }

  const lines: string[] = [];
  if (v4.length > 0) {
    lines.push(`add element inet ${safeTable} allowed_v4 { ${v4.join(", ")} }`);
  }
  if (v6.length > 0) {
    lines.push(`add element inet ${safeTable} allowed_v6 { ${v6.join(", ")} }`);
  }
  return lines.length > 0 ? `${lines.join("\n")}\n` : "";
}

/** Builds an atomic `nft -f <file>` batch that engages `seal_gate` drop and flushes both allowed IP sets. */
export function buildNftSealBatch(tableName: string): string {
  const safeTable = assertSafeIdentifier(tableName, "nft table name");
  return [
    `flush chain inet ${safeTable} seal_gate`,
    `add rule inet ${safeTable} seal_gate counter drop`,
    `flush set inet ${safeTable} allowed_v4`,
    `flush set inet ${safeTable} allowed_v6`,
    "",
  ].join("\n");
}

/** Builds an atomic `nft -f <file>` batch that clears stale IP sets and opens `seal_gate` for a fresh lease. */
export function buildNftUnsealBatch(tableName: string): string {
  const safeTable = assertSafeIdentifier(tableName, "nft table name");
  return [
    `flush set inet ${safeTable} allowed_v4`,
    `flush set inet ${safeTable} allowed_v6`,
    `flush chain inet ${safeTable} seal_gate`,
    "",
  ].join("\n");
}

/** Builds an atomic `nft -f <file>` batch that flushes `@allowed_v4` and `@allowed_v6` (used for mid-flight seal re-flush). */
export function buildNftFlushAllowedSetsBatch(tableName: string): string {
  const safeTable = assertSafeIdentifier(tableName, "nft table name");
  return [`flush set inet ${safeTable} allowed_v4`, `flush set inet ${safeTable} allowed_v6`, ""].join("\n");
}
