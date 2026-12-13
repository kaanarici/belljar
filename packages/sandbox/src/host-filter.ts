// SPDX-License-Identifier: Apache-2.0
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { debuglog } from "node:util";
import type * as Netns from "./netns-types.ts";

/** Per-port match clauses for an underlay peer: UDP-only (WireGuard) or TCP+UDP+UDP-associate (SOCKS5). */
export function underlayPeerPortMatches(peer: Netns.NetnsUnderlayPeer, peerPort: number): string[] {
  return peer.protocol === "udp"
    ? [`udp dport ${peerPort}`]
    : [`tcp dport ${peerPort}`, `udp dport ${peerPort}`, "udp dport 1024-65535"];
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
  adapter: Netns.NetnsSystemAdapter,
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

        debuglog("belljar")("host-filter: Could not remove temporary batch");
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
  adapter: Netns.NetnsSystemAdapter,
  params: {
    subnet: Netns.NetnsSubnetAllocation;
    tempDir: string;
    mode: Netns.NetnsUpstreamExitConfig["mode"];
    dnsPort: number;
    underlayPeer?: Netns.NetnsUnderlayPeer;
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
  const peerRules = (chain: HostIpFilterRuleHandle["chain"], p: Netns.NetnsUnderlayPeer) =>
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

          debuglog("belljar")("host-filter: Could not remove temporary filter rule");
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
  adapter: Netns.NetnsSystemAdapter,
  slot: number,
  handles: readonly HostIpFilterRuleHandle[],
  failures: Netns.NetnsTeardownStepFailure[],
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
