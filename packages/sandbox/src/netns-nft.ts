// SPDX-License-Identifier: Apache-2.0
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import { isLoopbackIp, isPrivateOrReservedIp } from "@belljar/engine";
import {
  allocateNetnsSlotSubnet,
  type HostUnderlayNftablesConfig,
  MAX_NETNS_SLOTS,
  type NetnsCommandInvocation,
  type NetnsNftablesRulesetConfig,
  type NetnsSubnetAllocation,
  type NetnsSystemAdapter,
  type NetnsTeardownStepFailure,
  type NetnsUnderlayPeer,
  type NetnsUpstreamExitConfig,
  PRIVATE_RESERVED_IPV4_CIDRS,
  PRIVATE_RESERVED_IPV6_CIDRS,
} from "./netns-types.ts";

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
  adapter: NetnsSystemAdapter,
  netnsName: string,
  args: readonly string[],
  stdin?: string,
): Promise<{ stdout: string; stderr: string }> {
  const invocation: NetnsCommandInvocation = {
    command: "ip",
    args: ["netns", "exec", netnsName, ...args],
    ...(stdin !== undefined ? { stdin } : {}),
  };
  return adapter.exec(invocation);
}

/** Per-port match clauses for an underlay peer: UDP-only (WireGuard) or TCP+UDP+UDP-associate (SOCKS5). */
function underlayPeerPortMatches(peer: NetnsUnderlayPeer, peerPort: number): string[] {
  return peer.protocol === "udp"
    ? [`udp dport ${peerPort}`]
    : [`tcp dport ${peerPort}`, `udp dport ${peerPort}`, "udp dport 1024-65535"];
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
 *    `tcp dport { 80, 443 }` and `udp dport 443` (HTTP/1.1, HTTP/2, HTTP/3 QUIC — never arbitrary ports).
 */
export function buildNetnsNftablesRuleset(config: NetnsNftablesRulesetConfig): string {
  if (!Number.isInteger(config.slot) || config.slot < 0 || config.slot >= MAX_NETNS_SLOTS) {
    throw new RangeError(`Invalid nftables slot: ${config.slot}`);
  }
  const defaults = allocateNetnsSlotSubnet(config.slot);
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
    `    ip daddr { ${PRIVATE_RESERVED_IPV4_CIDRS.join(", ")} } counter drop`,
    `    ip6 daddr { ${PRIVATE_RESERVED_IPV6_CIDRS.join(", ")} } counter drop`,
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
export function buildHostUnderlayNftablesRuleset(config: HostUnderlayNftablesConfig): string {
  if (!Number.isInteger(config.slot) || config.slot < 0 || config.slot >= MAX_NETNS_SLOTS) {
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
      `    iifname "${vethHostName}" ip daddr { ${PRIVATE_RESERVED_IPV4_CIDRS.join(", ")} } drop`,
      `    iifname "${vethHostName}" ip6 daddr { ${PRIVATE_RESERVED_IPV6_CIDRS.join(", ")} } drop`,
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

export function isLinuxResourceAbsentError(
  kind: "nft_table" | "ip_link" | "ip_netns",
  error: unknown,
): boolean {
  const errObj = error as { code?: unknown; syscall?: unknown; message?: unknown } | null | undefined;
  const msg = error instanceof Error ? error.message : String(error);
  // NEVER mistake a missing executable (spawn ENOENT) for a verified absent kernel resource!
  if (
    errObj?.code === "ENOENT" ||
    typeof errObj?.syscall === "string" ||
    /\bspawn\b.*\bENOENT\b|executable not found|command not found/i.test(msg)
  ) {
    return false;
  }
  switch (kind) {
    case "ip_link":
      return /cannot find device|device "[^"]+" does not exist/i.test(msg);
    case "nft_table":
      return (
        /could not process rule:\s*no such file or directory/i.test(msg) ||
        (/nft (?:-a\s+)?(?:delete (?:table|rule)|list (?:table|chain))/i.test(msg) &&
          /failed \(exit=\d+\)[^\n]*no such file or directory/i.test(msg))
      );
    case "ip_netns":
      return (
        /(cannot remove namespace file|cannot open network namespace)[^\n]*no such file or directory/i.test(
          msg,
        ) ||
        (/ip netns del/i.test(msg) && /failed \(exit=\d+\)[^\n]*no such file or directory/i.test(msg))
      );
  }
}

/**
 * Executes an `nft -f <path>` batch using a unique `0600` temp file (unlinked in `finally`).
 * Avoids `nft -f -` because Bun's `spawn` stdin is a Unix socketpair, which Linux `nftables v1.0.9`
 * rejects with `Error: Not a regular file: "/dev/stdin"`.
 */
export async function execNftFileBatch(
  adapter: NetnsSystemAdapter,
  content: string,
  options: { netnsName?: string; tempDir: string; label: string },
): Promise<void> {
  mkdirSync(options.tempDir, { recursive: true, mode: 0o700 });
  const nftPath = join(
    options.tempDir,
    `belljar-nft-${options.label}-${process.pid}-${randomBytes(8).toString("hex")}.nft`,
  );
  try {
    writeFileSync(nftPath, content, { mode: 0o600 });
    chmodSync(nftPath, 0o600);
    await adapter.exec(
      options.netnsName
        ? { command: "ip", args: ["netns", "exec", options.netnsName, "nft", "-f", nftPath] }
        : { command: "nft", args: ["-f", nftPath] },
    );
  } finally {
    if (existsSync(nftPath)) {
      try {
        unlinkSync(nftPath);
      } catch {
        // best-effort unlink of non-secret nft batch file
      }
    }
  }
}

export interface HostIpFilterRuleHandle {
  readonly chain: "INPUT" | "FORWARD";
  readonly handle: string;
}

/**
 * On hosts running an independent `policy drop` `table ip filter` (e.g. Ubuntu UFW/Docker iptables-nft at
 * priority 0), a separate `priority -5` table cannot bypass priority-0 drops. Inspects `table ip filter` and,
 * ONLY when `INPUT`/`FORWARD` has `policy drop`, inserts scoped per-slot accept rules. `onInserted` records
 * each exact kernel handle as soon as it exists so `removeHostIpFilterInteropRules` can delete it.
 */
export async function installHostIpFilterInteropRules(
  adapter: NetnsSystemAdapter,
  params: {
    subnet: NetnsSubnetAllocation;
    tempDir: string;
    mode: NetnsUpstreamExitConfig["mode"];
    dnsPort: number;
    underlayPeer?: NetnsUnderlayPeer;
  },
  onInserted: (handle: HostIpFilterRuleHandle) => void,
): Promise<void> {
  let ipFilterText = "";
  try {
    const listed = await adapter.exec({ command: "nft", args: ["list", "table", "ip", "filter"] });
    ipFilterText = listed.stdout;
  } catch {
    // Host does not have `table ip filter` (pure nftables host or mock adapter).
    return;
  }
  if (!ipFilterText || !/policy\s+drop/i.test(ipFilterText)) {
    return;
  }

  const { subnet, underlayPeer: peer } = params;
  const tag = `belljar-vm-${subnet.slot}`;
  const fromNetns = `iifname "${subnet.vethHostName}" ip saddr ${subnet.transitNetnsIp}`;
  const rule = (chain: HostIpFilterRuleHandle["chain"], match: string) => ({
    chain,
    ruleText: `insert rule ip filter ${chain} ${match} accept comment "${tag}"`,
  });
  const peerRules = (chain: HostIpFilterRuleHandle["chain"], p: NetnsUnderlayPeer) =>
    underlayPeerPortMatches(p, p.port).map((m) => rule(chain, `${fromNetns} ip daddr ${p.ip} ${m}`));
  const rulesToInsert: Array<{ chain: HostIpFilterRuleHandle["chain"]; ruleText: string }> = [];

  if (/chain\s+INPUT\s*\{[^}]*policy\s+drop/is.test(ipFilterText)) {
    rulesToInsert.push(
      rule("INPUT", `${fromNetns} ip daddr ${subnet.transitHostIp} udp dport ${params.dnsPort}`),
      rule("INPUT", `${fromNetns} ip daddr ${subnet.transitHostIp} tcp dport ${params.dnsPort}`),
    );
    if (peer && peer.ip === subnet.transitHostIp) rulesToInsert.push(...peerRules("INPUT", peer));
  }

  if (/chain\s+FORWARD\s*\{[^}]*policy\s+drop/is.test(ipFilterText)) {
    if (params.mode === "direct_nat") {
      rulesToInsert.push(
        rule("FORWARD", fromNetns),
        rule(
          "FORWARD",
          `oifname "${subnet.vethHostName}" ip daddr ${subnet.transitNetnsIp} ct state established,related`,
        ),
      );
    } else if (peer) {
      rulesToInsert.push(
        ...peerRules("FORWARD", peer),
        rule(
          "FORWARD",
          `oifname "${subnet.vethHostName}" ip saddr ${peer.ip} ip daddr ${subnet.transitNetnsIp} ct state established,related`,
        ),
      );
    }
  }

  mkdirSync(params.tempDir, { recursive: true, mode: 0o700 });
  for (const [i, { chain, ruleText }] of rulesToInsert.entries()) {
    const rulePath = join(
      params.tempDir,
      `belljar-nft-ipfilter-${subnet.slot}-${i}-${process.pid}-${randomBytes(6).toString("hex")}.nft`,
    );
    try {
      writeFileSync(rulePath, `${ruleText}\n`, { mode: 0o600 });
      chmodSync(rulePath, 0o600);
      const res = await adapter.exec({ command: "nft", args: ["--echo", "--handle", "-f", rulePath] });
      const handle = res.stdout.match(/#\s*handle\s+(\d+)/i)?.[1];
      if (!handle) {
        throw new Error(
          `nft --echo --handle did not return a rule handle for ip filter ${chain} (${tag}); refusing to leave an untracked host firewall rule`,
        );
      }
      onInserted({ chain, handle });
    } finally {
      if (existsSync(rulePath)) {
        try {
          unlinkSync(rulePath);
        } catch {
          // best-effort unlink of non-secret nft rule file
        }
      }
    }
  }
}

/**
 * Deletes tracked `table ip filter` interop rules. Each handle is first re-verified via
 * `nft -a list chain ip filter <CHAIN>` to still carry this slot's `comment "belljar-vm-<slot>"`, so a ruleset
 * flush + handle reuse can never delete an unrelated host firewall rule. Returns the handles still to retry.
 */
export async function removeHostIpFilterInteropRules(
  adapter: NetnsSystemAdapter,
  slot: number,
  handles: readonly HostIpFilterRuleHandle[],
  failures: NetnsTeardownStepFailure[],
): Promise<HostIpFilterRuleHandle[]> {
  const remaining: HostIpFilterRuleHandle[] = [];
  const expectedCommentToken = `comment "belljar-vm-${slot}"`;
  for (const chain of ["INPUT", "FORWARD"] as const) {
    const entries = handles.filter((h) => h.chain === chain);
    if (entries.length === 0) continue;
    const verifiedHandles = new Set<string>();
    try {
      const listed = await adapter.exec({
        command: "nft",
        args: ["-a", "list", "chain", "ip", "filter", chain],
      });
      for (const line of listed.stdout.split("\n")) {
        if (!line.includes(expectedCommentToken)) continue;
        const handle = line.match(/#\s*handle\s+(\d+)\b/i)?.[1];
        if (handle) verifiedHandles.add(handle);
      }
    } catch (error) {
      if (!isLinuxResourceAbsentError("nft_table", error)) {
        remaining.push(...entries);
        failures.push({ step: `host_ip_filter_list_${chain}`, error });
      }
      continue;
    }

    for (const entry of entries) {
      if (!verifiedHandles.has(entry.handle)) continue;
      try {
        await adapter.exec({
          command: "nft",
          args: ["delete", "rule", "ip", "filter", entry.chain, "handle", entry.handle],
        });
      } catch (error) {
        if (!isLinuxResourceAbsentError("nft_table", error)) {
          remaining.push(entry);
          failures.push({ step: `host_ip_filter_delete_${entry.chain}_${entry.handle}`, error });
        }
      }
    }
  }
  return remaining;
}
