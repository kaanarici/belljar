// SPDX-License-Identifier: Apache-2.0
// A network card for one machine: a network namespace, the links to it, the rules on both of its sides, and a name
// server. Nothing passes until a lease opens it, and nothing once that lease is over.
import dns from "node:dns/promises";
import { existsSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type EgressPolicy, ignored, inTurn } from "@belljar/contracts";
import { parseTargetUrl } from "@belljar/engine/internal";
import { DnsPolicyProxy, type DnsResolver } from "./dns.ts";
import {
  allowRules,
  filterRules,
  hostRules,
  machineRules,
  markedRules,
  openRules,
  shutRules,
} from "./firewall.ts";
import type { Running, run, start } from "./host.ts";
import { type Slot, type Slots, slotAt } from "./slots.ts";
import { MTU, planTunnel, type Tunnel, type UpstreamExit } from "./tunnel.ts";

const DNS_TIMEOUT_MS = 3_000;
const TUNNEL_DEVICE = "tunnel0";

export interface NetnsTapConfig {
  /** Accept that addresses and ports are checked, but not names. Needed for `allowedHosts` and `allowedOrigins`. */
  readonly allowIpOnlyDomainPolicy?: boolean;
  /** How packets leave the host (default: directly). */
  readonly upstreamExit?: UpstreamExit;
  /** The name server to ask, as `address` or `address:port` (default: the host's). */
  readonly upstreamDns?: string;
}

/** What the host does for it. */
export interface Host {
  readonly run: typeof run;
  readonly start: typeof start;
  /** Where the name server listens, if not on the machine's link. */
  readonly nameServer?: { readonly hostname: string; readonly port: number };
}

export class NetnsPolicyIncompatibleError extends Error {
  readonly code = "NETNS_POLICY_INCOMPATIBLE";
  constructor(
    readonly reason: string,
    why: string,
  ) {
    super(`netns_tap ${why}. Use the vsock_connect transport for that`);
    this.name = "NetnsPolicyIncompatibleError";
  }
}

export class NetnsTeardownError extends Error {
  readonly code = "NETNS_TEARDOWN_FAILED";
  constructor(
    netns: string,
    readonly failures: ReadonlyArray<{ readonly step: string; readonly error: unknown }>,
  ) {
    const why = failures.map(({ step, error }) => `${step}: ${error}`).join("; ");
    super(`Failed to tear down netns ${netns}: ${why}`);
    this.name = "NetnsTeardownError";
  }
}

/** Throws unless the kernel, which sees addresses and ports but no requests, can keep these rules. */
export function assertEnforceable(
  policy: EgressPolicy,
  { allowIpOnlyDomainPolicy }: NetnsTapConfig = {},
): void {
  const refuse = (reason: string, why: string): never => {
    throw new NetnsPolicyIncompatibleError(reason, why);
  };
  if (policy.allowPrivateIps)
    refuse("allow_private_ips_unsupported", "always drops private addresses, whatever allowPrivateIps says");
  if (policy.allowLoopbackOrigins?.length)
    refuse("loopback_origins_unsupported", "does not reach the loopback of the host (allowLoopbackOrigins)");
  if (policy.spkiPins?.length) refuse("spki_pins_unsupported", "does not see certificates (spkiPins)");
  if (policy.stripResourceTypes?.length)
    refuse("strip_resource_types_unsupported", "does not see what is requested (stripResourceTypes)");
  if (policy.maxBytes !== undefined) refuse("max_bytes_unsupported", "does not count bytes (maxBytes)");
  if (policy.followOffsiteRedirects === false)
    refuse("follow_offsite_redirects_unsupported", "does not see redirects (followOffsiteRedirects: false)");
  const listed = (entries: readonly string[] = []) =>
    entries.map((entry) => entry.trim()).filter((entry) => entry && entry !== "*");
  const origins = listed(policy.allowedOrigins);
  const hosts = listed(policy.allowedHosts);
  if ((origins.length || hosts.length) && !allowIpOnlyDomainPolicy)
    refuse(
      origins.length ? "allowed_origins_requires_vsock_or_opt_in" : "allowed_hosts_requires_vsock_or_opt_in",
      "cannot tell sites apart that share an address, unless you accept that with allowIpOnlyDomainPolicy",
    );
  for (const entry of origins) {
    const target = parseTargetUrl(entry);
    if (!target) refuse("invalid_allowed_origin", `cannot read the allowed origin "${entry}"`);
    else if (target.port !== (target.protocol === "https:" ? 443 : 80))
      refuse("origin_port_unsupported", `lets only ports 80 and 443 through, not "${entry}"`);
    else if (new URL(entry).href !== `${target.origin}/`)
      refuse("origin_path_unsupported", `cannot allow only a part of a site, as in "${entry}"`);
  }
  for (const entry of hosts)
    if (/[:/]/.test(entry)) refuse("invalid_allowed_host", `needs a bare host name, not "${entry}"`);
}

/** The program ran, and says that there is nothing to remove. */
const isAbsent = ({ code, message }: { code?: unknown; message?: string }) =>
  typeof code === "number" &&
  /cannot find device|does not exist|no such file or directory/i.test(message ?? "");

/** Takes everything of a slot off the host. What is gone already is no failure. */
async function takeDown(
  { run }: Pick<Host, "run">,
  slot: Slot,
  before: Readonly<Record<string, () => unknown>>,
): Promise<void> {
  const { netns, hostTable, outer } = slot;
  const failures: { step: string; error: unknown }[] = [];
  const steps = {
    ...before,
    filter_rules: async () => {
      const filter = await run(["nft", "-a", "list", "table", "ip", "filter"]);
      for (const rule of markedRules(filter, slot))
        await run(["nft", "delete", "rule", "ip", "filter", ...rule.split(" ")]);
    },
    host_table: () => run(["nft", "delete", "table", "inet", hostTable]),
    link: () => run(["ip", "link", "del", outer]),
    // As long as anything is left, so is the name: a later daemon finds the rest by it.
    namespace: () => failures.length || run(["ip", "netns", "del", netns]),
  };
  for (const [step, work] of Object.entries(steps))
    try {
      await work();
    } catch (error) {
      if (!isAbsent(error as Error)) failures.push({ step, error });
    }
  if (failures.length) throw new NetnsTeardownError(netns, failures);
}

/** What a killed daemon left of a slot, with whatever still runs in it. */
const takeDownLeft = (host: Pick<Host, "run">, slot: Slot): Promise<void> =>
  takeDown(host, slot, {
    processes: async () => {
      const pids = await host.run(["ip", "netns", "pids", slot.netns]);
      for (const pid of pids.split("\n").filter(Boolean)) process.kill(Number(pid), "SIGKILL");
    },
  });

/** Takes down all networks on this host. Only for who holds its lock: then no living daemon has any. */
export async function clearLeftNetworks(host: Pick<Host, "run">): Promise<void> {
  const names = await host.run(["ip", "netns", "list"]);
  for (const [, slot] of names.matchAll(/^belljar-vm-(\d+)\b/gm))
    await takeDownLeft(host, slotAt(Number(slot))).catch(ignored("network: leftovers"));
}

export class TapNetwork {
  readonly #names: DnsPolicyProxy;
  #resolver: DnsResolver = dns;
  readonly slot: Slot;
  #isThere = false;
  #isShut = false;
  #isGone = false;
  #tunnel?: Running;

  constructor(
    private readonly slots: Slots,
    private readonly config: NetnsTapConfig,
    private readonly host: Host,
    /** A private folder for rules and keys. */
    private readonly dir: string,
  ) {
    const slot = slots.take();
    this.slot = slot;
    const { upstreamDns } = config;
    if (upstreamDns) {
      const own = new dns.Resolver({ timeout: DNS_TIMEOUT_MS });
      own.setServers([upstreamDns]);
      this.#resolver = own;
    }
    this.#names = new DnsPolicyProxy({
      hostname: slot.hostIp,
      ...host.nameServer,
      resolver: this.#resolver,
      allow: (addresses, ttlSeconds) => this.#nft(allowRules(slot, addresses, ttlSeconds)),
    });
  }

  #run(...command: string[]): Promise<string> {
    return this.host.run(command);
  }
  #inside(...command: string[]): Promise<string> {
    return this.#run("ip", "netns", "exec", this.slot.netns, ...command);
  }
  /** From a file, because `nft` does not read what Bun pipes into it. */
  async #nft(rules: string, isInside = true): Promise<void> {
    const path = join(this.dir, `${crypto.randomUUID()}.nft`);
    writeFileSync(path, rules, { mode: 0o600 });
    try {
      await (isInside ? this.#inside("nft", "-f", path) : this.#run("nft", "-f", path));
    } finally {
      rmSync(path);
    }
  }

  /** Sets it up, shut. After a failure it still has to be closed. */
  async start(): Promise<void> {
    const { slot, config } = this;
    const { netns, tap, inner, outer, gatewayIp, hostIp, innerIp } = slot;
    const { upstreamExit = { mode: "direct_nat" } } = config;
    const tunnel = await planTunnel(upstreamExit, TUNNEL_DEVICE, this.#resolver);
    // Fails here, with nothing changed yet, where rules cannot be made.
    const tables = await this.#run("nft", "list", "tables");
    const hasFilter = tables.split("\n").includes("table ip filter");
    const filter = hasFilter ? await this.#run("nft", "list", "table", "ip", "filter") : "";
    if ((await this.#run("sysctl", "-n", "net.ipv4.ip_forward")).trim() !== "1")
      await this.#run("sysctl", "-w", "net.ipv4.ip_forward=1");
    const add = () => this.#run("ip", "netns", "add", netns);
    await add().catch(async () => {
      // A daemon that was killed left it behind, as no other may use these names at the same time.
      await takeDownLeft(this.host, slot).catch(ignored("network: leftovers"));
      await add();
    });
    this.#isThere = true;
    await this.#inside("ip", "link", "set", "lo", "up");
    await this.#inside("ip", "tuntap", "add", "dev", tap, "mode", "tap");
    await this.#inside("ip", "addr", "add", `${gatewayIp}/30`, "dev", tap);
    await this.#inside("ip", "link", "set", "dev", tap, "mtu", `${MTU}`, "up");
    await this.#inside("sysctl", "-qw", "net.ipv4.ip_forward=1");
    await this.#run("ip", "link", "add", outer, "type", "veth", "peer", "name", inner);
    await this.#run("ip", "link", "set", inner, "netns", netns);
    await this.#run("ip", "addr", "add", `${hostIp}/30`, "dev", outer);
    await this.#run("ip", "link", "set", "dev", outer, "mtu", `${MTU}`, "up");
    await this.#inside("ip", "addr", "add", `${innerIp}/30`, "dev", inner);
    await this.#inside("ip", "link", "set", "dev", inner, "mtu", `${MTU}`, "up");
    await this.#nft(hostRules(slot, tunnel?.server), false);
    const missing = filterRules(filter, slot, tunnel?.server);
    if (missing) await this.#nft(missing, false);
    const toHost = ["via", hostIp, "dev", inner];
    if (tunnel) {
      await this.#inside("ip", "route", "replace", `${tunnel.server.ip}/32`, ...toHost);
      await this.#dig(tunnel);
    }
    const out = tunnel ? ["dev", TUNNEL_DEVICE] : toHost;
    await this.#inside("ip", "route", "replace", "default", ...out);
    await this.#nft(machineRules(slot, tunnel ? TUNNEL_DEVICE : inner));
    await this.#names.start();
  }

  get #keys(): string {
    return join(this.dir, "tunnel.conf");
  }
  #forgetKeys(): void {
    const path = this.#keys;
    if (!existsSync(path)) return;
    writeFileSync(path, Buffer.alloc(statSync(path).size));
    rmSync(path);
  }

  async #dig({ address, config, program }: Tunnel): Promise<void> {
    const inside = ["ip", "netns", "exec", this.slot.netns];
    if (program) await this.#inside("ip", "tuntap", "add", "dev", TUNNEL_DEVICE, "mode", "tun");
    else {
      await this.#inside("ip", "link", "add", "dev", TUNNEL_DEVICE, "type", "wireguard");
      // Ubuntu lets `wg` read no file outside `/etc/wireguard`, but it may read a pipe.
      const setKeys = `cat | wg setconf ${TUNNEL_DEVICE} /dev/stdin`;
      await this.host.run([...inside, "sh", "-c", setKeys], config);
    }
    await this.#inside("ip", "addr", "add", address, "dev", TUNNEL_DEVICE);
    await this.#inside("ip", "link", "set", "dev", TUNNEL_DEVICE, "mtu", `${MTU}`, "up");
    if (!program) return;
    writeFileSync(this.#keys, config, { mode: 0o600 });
    this.#tunnel = this.host.start([...inside, ...program, this.#keys]);
  }

  /** Lets a lease out, by its rules. */
  open(policy: EgressPolicy): Promise<void> {
    assertEnforceable(policy, this.config);
    return inTurn(this, async () => {
      if (!this.#isShut) await this.#nft(openRules(this.slot));
      // It may have been shut meanwhile, which waits for its turn.
      if (this.#isShut) throw new Error(`The network of ${this.slot.netns} is shut`);
      this.#names.policy = policy;
    });
  }

  /** For good: no name is answered from now on, and once it settles the kernel drops every packet. */
  shut(): Promise<void> {
    this.#isShut = true;
    this.#names.policy = undefined;
    return inTurn(this, async () => {
      if (this.#isThere) await this.#nft(shutRules(this.slot));
    });
  }

  /** Throws while something of it is left on the host. Then call it again: what is gone already is no failure. */
  async close(): Promise<void> {
    if (this.#isGone) return;
    this.#isShut = true;
    this.#names.close();
    if (this.#isThere) await this.#remove();
    this.#isGone = true;
    this.slots.give(this.slot);
  }

  #remove(): Promise<void> {
    return takeDown(this.host, this.slot, {
      tunnel: async () => {
        const { pid } = this.#tunnel ?? {};
        if ((await this.#tunnel?.kill()) === false) throw new Error(`its process ${pid} does not end`);
      },
      tunnel_keys: () => this.#forgetKeys(),
    });
  }
}
