// SPDX-License-Identifier: Apache-2.0
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EgressPolicy } from "@belljar/contracts";
import { DnsPolicyProxy } from "./dns-policy-proxy.ts";
import {
  assertPort,
  buildHostUnderlayNftablesRuleset,
  buildNetnsNftablesRuleset,
  buildNftAllowIpsBatch,
  buildNftFlushAllowedSetsBatch,
  buildNftSealBatch,
  buildNftUnsealBatch,
  execNftFileBatch,
  type HostIpFilterRuleHandle,
  installHostIpFilterInteropRules,
  isLinuxResourceAbsentError,
  netnsExec,
  removeHostIpFilterInteropRules,
} from "./netns-nft.ts";
import {
  allocateNetnsSlotSubnet,
  DEFAULT_NETNS_MTU,
  type NetnsCommandInvocation,
  type NetnsDnsProxyLike,
  type NetnsSealOptions,
  type NetnsSlotAllocator,
  type NetnsSubnetAllocation,
  type NetnsSystemAdapter,
  type NetnsTapConfig,
  type NetnsTapSessionLike,
  NetnsTeardownError,
  type NetnsTeardownStepFailure,
  validateNetnsEgressPolicy,
} from "./netns-types.ts";
import {
  configureUpstreamExit,
  createDefaultSystemAdapter,
  type PreparedUpstreamExit,
  prepareUpstreamExit,
  releaseUpstreamExit,
  type UpstreamExitCustody,
} from "./netns-upstream.ts";

export {
  buildHostUnderlayNftablesRuleset,
  buildNetnsNftablesRuleset,
  buildNftAllowIpsBatch,
  buildNftFlushAllowedSetsBatch,
  buildNftSealBatch,
  buildNftUnsealBatch,
} from "./netns-nft.ts";
export {
  allocateNetnsSlotSubnet,
  DEFAULT_NETNS_MTU,
  type FirecrackerEgressTransport,
  type HostUnderlayNftablesConfig,
  MAX_NETNS_SLOTS,
  type NetnsCommandInvocation,
  type NetnsDnsProxyLike,
  type NetnsNftablesRulesetConfig,
  NetnsPolicyIncompatibleError,
  type NetnsSealOptions,
  NetnsSlotAllocator,
  type NetnsSubnetAllocation,
  type NetnsSystemAdapter,
  type NetnsTapConfig,
  type NetnsTapSessionLike,
  NetnsTeardownError,
  type NetnsTeardownStepFailure,
  type NetnsTunnelHandle,
  type NetnsUnderlayPeer,
  type NetnsUpstreamExitConfig,
  PRIVATE_RESERVED_IPV4_CIDRS,
  PRIVATE_RESERVED_IPV6_CIDRS,
  validateNetnsEgressPolicy,
} from "./netns-types.ts";
export { parseWireGuardEndpoint } from "./netns-upstream.ts";

/**
 * Manages the full lifecycle of a single per-VM Linux `netns` + Virtio-TAP + `nftables`
 * SSRF/allowlist/seal_gate guard + host underlay `belljar_host_<slot>` + host DNS policy proxy
 * + optional WireGuard / SOCKS5-UDP tunnel.
 *
 * Teardown custody guarantee: `destroy()` tracks per-resource cleanup completion, never swallows
 * errors, retains the allocated slot on partial failure by throwing `NetnsTeardownError`, and
 * retries ONLY remaining uncleaned steps on subsequent `destroy()` calls until everything succeeds.
 */
export class NetnsTapSession implements NetnsTapSessionLike {
  readonly slot: number;
  readonly subnet: NetnsSubnetAllocation;
  readonly netnsName: string;
  readonly tapName: string;
  readonly guestMac: string;
  readonly mtu: number;
  readonly runVmmInNetns: boolean;
  readonly nftablesRuleset: string;
  readonly hostNftablesRuleset: string;

  private readonly adapter: NetnsSystemAdapter;
  private readonly tempDir: string;
  private readonly allowIpOnlyDomainPolicy: boolean;
  private readonly releaseSlot?: () => void;
  private readonly upstreamCustody: UpstreamExitCustody = {};
  private dnsProxy?: NetnsDnsProxyLike;
  private netnsCreated = false;
  private vethHostCreated = false;
  private hostNftTableCreated = false;
  private hostIpFilterRuleHandles: HostIpFilterRuleHandle[] = [];
  private netnsNftInstalled = false;
  private tapCreated = false;
  private sealed: boolean;
  private permanentlySealed = false;
  private sealGeneration = 0;
  private gateOpChain: Promise<void> = Promise.resolve();
  private _destroyed = false;
  private destroyPromise: Promise<void> | null = null;

  private constructor(params: {
    subnet: NetnsSubnetAllocation;
    runVmmInNetns: boolean;
    nftablesRuleset: string;
    hostNftablesRuleset: string;
    adapter: NetnsSystemAdapter;
    tempDir: string;
    allowIpOnlyDomainPolicy: boolean;
    startSealed: boolean;
    releaseSlot?: () => void;
  }) {
    this.slot = params.subnet.slot;
    this.subnet = params.subnet;
    this.netnsName = params.subnet.netnsName;
    this.tapName = params.subnet.tapName;
    this.guestMac = params.subnet.guestMac;
    this.mtu = params.subnet.mtu;
    this.runVmmInNetns = params.runVmmInNetns;
    this.nftablesRuleset = params.nftablesRuleset;
    this.hostNftablesRuleset = params.hostNftablesRuleset;
    this.adapter = params.adapter;
    this.tempDir = params.tempDir;
    this.allowIpOnlyDomainPolicy = params.allowIpOnlyDomainPolicy;
    this.sealed = params.startSealed;
    this.releaseSlot = params.releaseSlot;
  }

  get destroyed(): boolean {
    return this._destroyed;
  }

  static async create(options: {
    slot?: number;
    allocator?: NetnsSlotAllocator;
    config?: NetnsTapConfig;
    policy?: EgressPolicy;
    startSealed?: boolean;
  }): Promise<NetnsTapSession> {
    const cfg = options.config ?? {};
    const allowIpOnlyDomainPolicy = Boolean(cfg.allowIpOnlyDomainPolicy);
    const initialPolicy = options.policy ?? {};
    validateNetnsEgressPolicy(initialPolicy, { allowIpOnlyDomainPolicy });

    const mtu = cfg.mtu ?? DEFAULT_NETNS_MTU;
    const dnsPort = assertPort(cfg.dnsPort ?? 53, "dnsPort");
    const startSealed = options.startSealed ?? true;
    const adapter = cfg.systemAdapter ?? createDefaultSystemAdapter();
    const tempDir = cfg.tempConfigDir ?? join(tmpdir(), "belljar-netns-cfg");

    // Pre-validate & resolve underlay peer BEFORE allocating slot or mutating kernel namespaces.
    const upstream = await prepareUpstreamExit(
      cfg.upstreamExit ?? { mode: "direct_nat" },
      adapter,
      cfg.dnsResolver,
    );

    let subnet: NetnsSubnetAllocation;
    let releaseSlot: (() => void) | undefined;
    const allocator = options.allocator;
    if (allocator) {
      const allocated = allocator.allocate(mtu);
      subnet = allocated;
      let slotReleased = false;
      releaseSlot = () => {
        if (!slotReleased) {
          slotReleased = true;
          allocator.release(allocated.slot);
        }
      };
    } else {
      subnet = allocateNetnsSlotSubnet(options.slot ?? 0, mtu);
    }

    const upstreamInterface =
      upstream.mode === "direct_nat"
        ? subnet.vethNetnsName
        : upstream.mode === "wireguard"
          ? subnet.wgInterfaceName
          : subnet.tunInterfaceName;

    const session = new NetnsTapSession({
      subnet,
      runVmmInNetns: cfg.runVmmInNetns ?? true,
      nftablesRuleset: buildNetnsNftablesRuleset({
        slot: subnet.slot,
        tableName: subnet.nftTableName,
        tapName: subnet.tapName,
        gatewayIp: subnet.gatewayIp,
        guestIp: subnet.guestIp,
        transitHostIp: subnet.transitHostIp,
        vethNetnsName: subnet.vethNetnsName,
        dnsPort,
        upstreamInterface,
        enableMasquerade: upstream.mode === "direct_nat",
        startSealed,
        ...(cfg.setTimeoutSeconds !== undefined ? { setTimeoutSeconds: cfg.setTimeoutSeconds } : {}),
      }),
      hostNftablesRuleset: buildHostUnderlayNftablesRuleset({
        slot: subnet.slot,
        tableName: subnet.hostNftTableName,
        vethHostName: subnet.vethHostName,
        transitHostIp: subnet.transitHostIp,
        transitNetnsIp: subnet.transitNetnsIp,
        dnsPort,
        mode: upstream.mode,
        ...(upstream.mode === "direct_nat" && upstream.exit.hostOutInterface
          ? { hostOutInterface: upstream.exit.hostOutInterface }
          : {}),
        ...(upstream.underlayPeer ? { underlayPeer: upstream.underlayPeer } : {}),
      }),
      adapter,
      tempDir,
      allowIpOnlyDomainPolicy,
      startSealed,
      releaseSlot,
    });

    try {
      await session.setup({ upstream, cfg, dnsPort, policy: initialPolicy, startSealed });
      return session;
    } catch (error) {
      // If rollback teardown itself fails, propagate NetnsTeardownError and retain slot custody.
      await session.destroy();
      throw error;
    }
  }

  private async setup(params: {
    upstream: PreparedUpstreamExit;
    cfg: NetnsTapConfig;
    dnsPort: number;
    policy: EgressPolicy;
    startSealed: boolean;
  }): Promise<void> {
    const { subnet, adapter } = this;
    const exec = (...args: string[]) => adapter.exec({ command: "ip", args });
    const ns = (...args: string[]) => netnsExec(adapter, subnet.netnsName, args);

    // 1. Ensure host IPv4 forwarding is enabled for the veth transit underlay.
    const hostForward = await adapter.exec({ command: "sysctl", args: ["-n", "net.ipv4.ip_forward"] });
    if (hostForward.stdout.trim() !== "1") {
      await adapter.exec({ command: "sysctl", args: ["-w", "net.ipv4.ip_forward=1"] });
    }

    // 2. Create isolated per-VM network namespace.
    await exec("netns", "add", subnet.netnsName);
    this.netnsCreated = true;

    // 3. Bring up loopback and create TAP device inside the netns.
    await ns("ip", "link", "set", "lo", "up");
    await ns("ip", "tuntap", "add", "dev", subnet.tapName, "mode", "tap");
    this.tapCreated = true;
    await ns("ip", "addr", "add", `${subnet.gatewayIp}/30`, "dev", subnet.tapName);
    await ns("ip", "link", "set", "dev", subnet.tapName, "mtu", String(subnet.mtu), "up");
    await ns("sysctl", "-qw", "net.ipv4.ip_forward=1");

    // 4. Per-slot veth transit link in ALL 3 upstream modes (`pvh<slot>` host <-> `pvn<slot>` netns):
    //    the host DNS bind target (`10.201.<slot>.1:53`) and the constrained underlay.
    await exec("link", "add", subnet.vethHostName, "type", "veth", "peer", "name", subnet.vethNetnsName);
    this.vethHostCreated = true;
    await exec("link", "set", subnet.vethNetnsName, "netns", subnet.netnsName);
    await exec("addr", "add", `${subnet.transitHostIp}/30`, "dev", subnet.vethHostName);
    await exec("link", "set", "dev", subnet.vethHostName, "mtu", String(subnet.mtu), "up");
    await ns("ip", "addr", "add", `${subnet.transitNetnsIp}/30`, "dev", subnet.vethNetnsName);
    await ns("ip", "link", "set", "dev", subnet.vethNetnsName, "mtu", String(subnet.mtu), "up");

    // 5. Install scoped per-slot host `nftables` table (`inet belljar_host_<slot>`) via 0600 temp file,
    //    plus `table ip filter` interop rules on `policy drop` (UFW/Docker) hosts.
    await execNftFileBatch(adapter, this.hostNftablesRuleset, {
      tempDir: this.tempDir,
      label: `host-${subnet.slot}`,
    });
    this.hostNftTableCreated = true;
    await installHostIpFilterInteropRules(
      adapter,
      {
        subnet,
        tempDir: this.tempDir,
        mode: params.upstream.mode,
        dnsPort: params.dnsPort,
        ...(params.upstream.underlayPeer ? { underlayPeer: params.upstream.underlayPeer } : {}),
      },
      (handle) => this.hostIpFilterRuleHandles.push(handle),
    );

    // 6. Configure pluggable upstream exit mode inside the netns.
    await configureUpstreamExit(adapter, subnet, params.upstream, this.tempDir, this.upstreamCustody);

    // 7. Install fail-closed per-VM nftables ruleset via 0600 temp file BEFORE starting DNS or VM.
    await execNftFileBatch(adapter, this.nftablesRuleset, {
      netnsName: subnet.netnsName,
      tempDir: this.tempDir,
      label: `vm-${subnet.slot}`,
    });
    this.netnsNftInstalled = true;

    // 8. Start per-VM host DNS policy proxy on host veth `10.201.<slot>.1:<dnsPort>` (always local in host netns!).
    const startDns = adapter.startDnsProxy ?? ((opts) => DnsPolicyProxy.start(opts));
    this.dnsProxy = await startDns({
      bindHost: params.cfg.dnsBindHost ?? subnet.transitHostIp,
      port: params.dnsPort,
      policy: params.policy,
      startSealed: params.startSealed,
      ...(params.cfg.dnsResolver ? { resolver: params.cfg.dnsResolver } : {}),
      ...(params.cfg.upstreamDns ? { upstreamDns: params.cfg.upstreamDns } : {}),
      onAllowIps: async (ips, ttlSeconds) => {
        const gen = this.sealGeneration;
        if (this.sealed || this._destroyed) {
          throw new Error(`netns ${subnet.netnsName} is sealed`);
        }
        const batch = buildNftAllowIpsBatch(subnet.nftTableName, ips, ttlSeconds);
        if (!batch) return;
        await this.execNetnsNft(batch, `allow-${subnet.slot}`);
        if (this.sealed || this._destroyed || this.sealGeneration !== gen) {
          await this.flushAllowedSets();
        }
      },
      onSealedPostInsert: () => this.flushAllowedSets(),
    });
  }

  private execNetnsNft(batch: string, label: string): Promise<void> {
    return execNftFileBatch(this.adapter, batch, {
      netnsName: this.subnet.netnsName,
      tempDir: this.tempDir,
      label,
    });
  }

  private async flushAllowedSets(): Promise<void> {
    if (!this.netnsNftInstalled || !this.netnsCreated) return;
    await this.execNetnsNft(buildNftFlushAllowedSetsBatch(this.subnet.nftTableName), `flush-${this.slot}`);
  }

  bindPolicy(policy: EgressPolicy): void {
    validateNetnsEgressPolicy(policy, { allowIpOnlyDomainPolicy: this.allowIpOnlyDomainPolicy });
    this.dnsProxy?.setPolicy(policy);
  }

  private enqueueGateOp<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.gateOpChain.catch(() => {});
    const run = prev.then(fn);
    this.gateOpChain = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  async seal(options?: NetnsSealOptions): Promise<void> {
    // Synchronously bump generation and seal DNS BEFORE queueing so no new queries or
    // concurrent/queued unseal operations can ever reopen the kernel gate or DNS proxy.
    this.sealed = true;
    if (options?.permanent) {
      this.permanentlySealed = true;
    }
    this.sealGeneration += 1;
    this.dnsProxy?.seal();

    return this.enqueueGateOp(async () => {
      if (this.netnsNftInstalled && this.netnsCreated) {
        await this.execNetnsNft(buildNftSealBatch(this.subnet.nftTableName), `seal-${this.slot}`);
      }
    });
  }

  async unseal(): Promise<void> {
    if (this._destroyed || this.permanentlySealed) {
      throw new Error(`Cannot unseal permanently sealed or destroyed netns session ${this.netnsName}`);
    }
    const expectedGen = this.sealGeneration;
    return this.enqueueGateOp(async () => {
      if (this._destroyed || this.permanentlySealed || this.sealGeneration !== expectedGen) {
        throw new Error(`Aborted unseal for netns session ${this.netnsName}: sealed concurrently`);
      }
      if (this.netnsNftInstalled && this.netnsCreated) {
        await this.execNetnsNft(buildNftUnsealBatch(this.subnet.nftTableName), `unseal-${this.slot}`);
      }
      // Recheck after awaiting nft: if seal() arrived while nft was executing, do NOT open DNS
      // and leave the subsequent queued seal() to re-install seal_gate drop.
      if (this._destroyed || this.permanentlySealed || this.sealGeneration !== expectedGen) {
        throw new Error(
          `Aborted unseal for netns session ${this.netnsName}: sealed during kernel transition`,
        );
      }
      this.sealed = false;
      this.sealGeneration += 1;
      this.dnsProxy?.unseal();
    });
  }

  destroy(): Promise<void> {
    if (this._destroyed) return Promise.resolve();
    if (this.destroyPromise) return this.destroyPromise;
    const run = this.performDestroy().finally(() => {
      if (this.destroyPromise === run) {
        this.destroyPromise = null;
      }
    });
    this.destroyPromise = run;
    return run;
  }

  /**
   * Runs one teardown command; returns true once the resource is gone (deleted, or verified already absent).
   * Any other failure is recorded and the resource stays in custody for the next `destroy()`.
   */
  private async removeResource(
    step: string,
    kind: "nft_table" | "ip_link" | "ip_netns",
    invocation: NetnsCommandInvocation,
    failures: NetnsTeardownStepFailure[],
  ): Promise<boolean> {
    try {
      await this.adapter.exec(invocation);
      return true;
    } catch (error) {
      if (isLinuxResourceAbsentError(kind, error)) return true;
      failures.push({ step, error });
      return false;
    }
  }

  private async performDestroy(): Promise<void> {
    const failures: NetnsTeardownStepFailure[] = [];
    const { subnet } = this;

    // 1. Synchronously seal DNS proxy and close socket.
    this.sealed = true;
    this.permanentlySealed = true;
    this.sealGeneration += 1;
    if (this.dnsProxy) {
      try {
        this.dnsProxy.seal();
        this.dnsProxy.close();
        this.dnsProxy = undefined;
      } catch (error) {
        failures.push({ step: "dns_proxy_close", error });
      }
    }

    // 2-3. Kill any tunnel subprocess (confirming exit) and zero-wipe its 0600 config file.
    await releaseUpstreamExit(this.upstreamCustody, failures);

    // 4. Delete handle-verified host `table ip filter` interop rules, then the per-slot host table.
    if (this.hostIpFilterRuleHandles.length > 0) {
      this.hostIpFilterRuleHandles = await removeHostIpFilterInteropRules(
        this.adapter,
        this.slot,
        this.hostIpFilterRuleHandles,
        failures,
      );
    }
    if (this.hostNftTableCreated) {
      this.hostNftTableCreated = !(await this.removeResource(
        "host_nft_delete",
        "nft_table",
        { command: "nft", args: ["delete", "table", "inet", subnet.hostNftTableName] },
        failures,
      ));
    }

    // 5. Delete host-side veth if created.
    if (this.vethHostCreated) {
      this.vethHostCreated = !(await this.removeResource(
        "veth_delete",
        "ip_link",
        { command: "ip", args: ["link", "del", subnet.vethHostName] },
        failures,
      ));
    }

    // 6. Delete TAP if created.
    if (this.tapCreated && this.netnsCreated) {
      this.tapCreated = !(await this.removeResource(
        "tap_delete",
        "ip_link",
        { command: "ip", args: ["netns", "exec", subnet.netnsName, "ip", "link", "del", subnet.tapName] },
        failures,
      ));
    }

    // 7. Delete per-VM netns (atomically destroys remaining interfaces, WireGuard, routes, nftables).
    if (
      this.netnsCreated &&
      (await this.removeResource(
        "netns_delete",
        "ip_netns",
        { command: "ip", args: ["netns", "del", subnet.netnsName] },
        failures,
      ))
    ) {
      this.netnsCreated = false;
      this.netnsNftInstalled = false;
      this.tapCreated = false;
    }

    if (failures.length > 0) {
      // Retain custody, retryable session handle, and slot allocation until a retry confirms cleanup!
      throw new NetnsTeardownError(this.netnsName, this.slot, failures, this);
    }

    this._destroyed = true;
    this.releaseSlot?.();
  }
}
