// SPDX-License-Identifier: Apache-2.0
import type { EgressPolicy } from "@belljar/contracts";
import type { DnsResolver } from "./dns-policy-proxy.ts";

export type FirecrackerEgressTransport = "vsock_connect" | "netns_tap";

export const DEFAULT_NETNS_MTU = 1280;
export const MAX_NETNS_SLOTS = 16_384; // 10.200.0.0/16 split into non-overlapping /30 blocks

export const PRIVATE_RESERVED_IPV4_CIDRS = [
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
] as const;

export const PRIVATE_RESERVED_IPV6_CIDRS = [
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
] as const;

export class NetnsPolicyIncompatibleError extends Error {
  readonly code = "NETNS_POLICY_INCOMPATIBLE";
  readonly reason: string;

  constructor(reason: string, message: string) {
    super(message);
    this.name = "NetnsPolicyIncompatibleError";
    this.reason = reason;
  }
}

export interface NetnsTeardownStepFailure {
  readonly step: string;
  readonly error: unknown;
}

export class NetnsTeardownError extends Error {
  readonly code = "NETNS_TEARDOWN_FAILED";
  readonly netnsName: string;
  readonly slot: number;
  readonly failures: readonly NetnsTeardownStepFailure[];
  /** Partially torn-down session handle preserved for retryable cleanup custody. */
  readonly session?: NetnsTapSessionLike;

  constructor(
    netnsName: string,
    slot: number,
    failures: readonly NetnsTeardownStepFailure[],
    session?: NetnsTapSessionLike,
  ) {
    const summary = failures
      .map((f) => `${f.step}: ${f.error instanceof Error ? f.error.message : String(f.error)}`)
      .join("; ");
    super(`Failed to tear down netns ${netnsName} (slot ${slot}): ${summary}`);
    this.name = "NetnsTeardownError";
    this.netnsName = netnsName;
    this.slot = slot;
    this.failures = failures;
    this.session = session;
  }
}

export interface NetnsSubnetAllocation {
  readonly slot: number;
  readonly cidr: string;
  readonly prefixLen: 30;
  readonly networkIp: string;
  readonly gatewayIp: string;
  readonly guestIp: string;
  readonly broadcastIp: string;
  readonly transitCidr: string;
  readonly transitHostIp: string;
  readonly transitNetnsIp: string;
  readonly netnsName: string;
  readonly nftTableName: string;
  readonly hostNftTableName: string;
  readonly tapName: string;
  readonly vethHostName: string;
  readonly vethNetnsName: string;
  readonly wgInterfaceName: string;
  readonly tunInterfaceName: string;
  readonly guestMac: string;
  readonly mtu: number;
}

export interface NetnsUnderlayPeer {
  readonly ip: string;
  readonly port: number;
  readonly protocol: "udp" | "tcp_udp";
}

export type NetnsUpstreamExitConfig =
  | {
      readonly mode: "direct_nat";
      /** Optional host egress interface name for scoped host `belljar_host_<slot>` forward/masquerade rules. */
      readonly hostOutInterface?: string;
    }
  | {
      readonly mode: "wireguard";
      /**
       * Path to operator-supplied WireGuard configuration file (e.g. `0600`).
       * Must specify a `[Peer]` `Endpoint = <host>:<port>` (or pass explicit `endpointHost`/`endpointPort`).
       * Contents are piped via stdin to `wg setconf <iface> /dev/stdin` and are NEVER logged or passed via argv.
       */
      readonly configFilePath: string;
      /** Interface address CIDR assigned inside the netns (default: `10.66.0.2/32`). */
      readonly interfaceAddress?: string;
      /** Optional MTU for the WireGuard interface (default: `1280`). */
      readonly mtu?: number;
      /** Optional explicit WireGuard peer host (overrides `Endpoint` parsed from config for underlay routing). */
      readonly endpointHost?: string;
      /** Optional explicit WireGuard peer UDP port (overrides `Endpoint` parsed from config for underlay routing). */
      readonly endpointPort?: number;
    }
  | {
      readonly mode: "socks5_tunnel";
      /** Tunnel binary flavor: `hev-socks5-tunnel` (default) or `tun2proxy`. */
      readonly implementation?: "hev-socks5-tunnel" | "tun2proxy";
      /** Optional explicit binary path. */
      readonly binaryPath?: string;
      /** Upstream SOCKS5 proxy host (IP or hostname). */
      readonly proxyHost: string;
      /** Upstream SOCKS5 proxy port. */
      readonly proxyPort: number;
      /** Optional SOCKS5 username (written ONLY to a 0600 temp config file, wiped on teardown). */
      readonly username?: string;
      /** Optional SOCKS5 password (written ONLY to a 0600 temp config file, wiped on teardown). */
      readonly password?: string;
      /** UDP forwarding mode for `hev-socks5-tunnel`: `"udp"` (RFC 1928 UDP ASSOCIATE, default) or `"tcp"`. */
      readonly udpMode?: "udp" | "tcp";
      /** Optional TUN IPv4/CIDR inside the netns (default: `198.18.0.1/30`). */
      readonly tunAddress?: string;
    };

export interface NetnsNftablesRulesetConfig {
  readonly slot: number;
  readonly tableName?: string;
  readonly tapName: string;
  readonly gatewayIp: string;
  readonly guestIp: string;
  /** Host end of the per-slot transit veth (`10.201.<slot>.1`); guest DNS is DNAT'd here. */
  readonly transitHostIp?: string;
  /** Netns end of the per-slot transit veth (`pvn<slot>`). */
  readonly vethNetnsName?: string;
  /** Host `DnsPolicyProxy` UDP/TCP listen port on `transitHostIp` (default: `53`). */
  readonly dnsPort?: number;
  readonly upstreamInterface?: string;
  readonly enableMasquerade?: boolean;
  /** When true, populates `chain seal_gate` (priority -10) with an immediate `drop` rule. */
  readonly startSealed?: boolean;
  readonly setTimeoutSeconds?: number;
}

export interface HostUnderlayNftablesConfig {
  readonly slot: number;
  readonly tableName?: string;
  readonly vethHostName: string;
  readonly transitHostIp: string;
  readonly transitNetnsIp: string;
  readonly dnsPort?: number;
  readonly mode: NetnsUpstreamExitConfig["mode"];
  readonly hostOutInterface?: string;
  readonly underlayPeer?: NetnsUnderlayPeer;
}

export interface NetnsCommandInvocation {
  readonly command: string;
  readonly args: readonly string[];
  readonly stdin?: string;
}

export interface NetnsTunnelHandle {
  readonly pid?: number;
  isAlive?(): boolean;
  kill(): Promise<{ exited?: boolean } | undefined> | Promise<void> | { exited?: boolean } | void;
}

export interface NetnsDnsProxyLike {
  readonly bindHost: string;
  readonly port: number;
  setPolicy(policy: EgressPolicy): void;
  seal(): void;
  unseal(): void;
  close(): void;
}

export interface NetnsSystemAdapter {
  exec(invocation: NetnsCommandInvocation): Promise<{ stdout: string; stderr: string }>;
  spawnTunnel?(invocation: {
    command: string;
    args: readonly string[];
    netnsName: string;
  }): Promise<NetnsTunnelHandle>;
  startDnsProxy?(options: {
    bindHost: string;
    port: number;
    policy: EgressPolicy;
    startSealed: boolean;
    resolver?: DnsResolver;
    upstreamDns?: { host: string; port?: number; timeoutMs?: number };
    onAllowIps: (ips: readonly string[], ttlSeconds: number) => Promise<void>;
    onSealedPostInsert?: () => Promise<void>;
  }): Promise<NetnsDnsProxyLike>;
  readFile?(path: string): string;
}

export interface NetnsTapConfig {
  /** Upstream exit mode inside the per-VM netns (default: `{ mode: "direct_nat" }`). */
  readonly upstreamExit?: NetnsUpstreamExitConfig;
  /** Guest `eth0` / TAP MTU (default: `1280` so 1200-byte QUIC Initial packets never fragment). */
  readonly mtu?: number;
  /** Override DNS proxy bind host (defaults to the host transit veth IP `10.201.<slot>.1`). */
  readonly dnsBindHost?: string;
  /** Override DNS proxy UDP port (default: `53`). */
  readonly dnsPort?: number;
  /** Optional custom DNS resolver (for tests or upstream forwarders). */
  readonly dnsResolver?: DnsResolver;
  /** Optional upstream UDP DNS server for the per-VM DNS policy proxy. */
  readonly upstreamDns?: { host: string; port?: number; timeoutMs?: number };
  /** Whether to wrap Firecracker VMM execution inside `ip netns exec <netnsName>` on Linux (default: `true`). */
  readonly runVmmInNetns?: boolean;
  /** Default timeout (seconds) on `@allowed_v4` / `@allowed_v6` nftables sets (default: `300`). */
  readonly setTimeoutSeconds?: number;
  /**
   * Explicit opt-in acknowledging that `netns_tap` enforces kernel private/metadata SSRF,
   * port 80/443, and DNS-level domain gating (NOT HTTP Host / TLS SNI / shared-CDN isolation).
   * Required when binding `allowedOrigins` or `allowedHosts` to `netns_tap`. Default: `false`.
   */
  readonly allowIpOnlyDomainPolicy?: boolean;
  /** Optional directory for `0600` temporary tunnel/nftables config files. */
  readonly tempConfigDir?: string;
  /** Injectable system adapter for testing without Linux `CAP_NET_ADMIN`. */
  readonly systemAdapter?: NetnsSystemAdapter;
}

export interface NetnsSealOptions {
  /** Once permanently sealed (e.g. lease revocation), any concurrent or future `unseal()` fails closed. */
  readonly permanent?: boolean;
}

export interface NetnsTapSessionLike {
  readonly slot: number;
  readonly subnet: NetnsSubnetAllocation;
  readonly netnsName: string;
  readonly tapName: string;
  readonly guestMac: string;
  readonly mtu: number;
  readonly runVmmInNetns: boolean;
  readonly destroyed: boolean;
  bindPolicy(policy: EgressPolicy): void;
  seal(options?: NetnsSealOptions): Promise<void> | void;
  unseal(): Promise<void> | void;
  destroy(): Promise<void>;
}

/**
 * Validates that an `EgressPolicy` is honestly enforceable by the `netns_tap` transport.
 *
 * `netns_tap` enforces kernel-level private/metadata SSRF blocking, outbound port 80/443
 * locking, and DNS-level domain gating, NOT HTTP Host / TLS SNI / shared-CDN
 * isolation or HTTP body/redirect/SPKI inspection (use default `vsock_connect` for those).
 */
export function validateNetnsEgressPolicy(
  policy: EgressPolicy,
  options: { allowIpOnlyDomainPolicy?: boolean } = {},
): void {
  const allowIpOnly = Boolean(options.allowIpOnlyDomainPolicy);

  if (policy.allowPrivateIps === true) {
    throw new NetnsPolicyIncompatibleError(
      "allow_private_ips_unsupported",
      "netns_tap unconditionally drops private/reserved/metadata CIDRs in nftables and cannot honor allowPrivateIps: true",
    );
  }
  if ((policy.allowLoopbackOrigins?.length ?? 0) > 0) {
    throw new NetnsPolicyIncompatibleError(
      "loopback_origins_unsupported",
      "netns_tap isolates guest loopback inside the microVM and cannot honor allowLoopbackOrigins; use default vsock_connect transport",
    );
  }
  if ((policy.spkiPins?.length ?? 0) > 0) {
    throw new NetnsPolicyIncompatibleError(
      "spki_pins_unsupported",
      "netns_tap does not terminate TLS and cannot enforce spkiPins; use default vsock_connect transport",
    );
  }
  if ((policy.stripResourceTypes?.length ?? 0) > 0) {
    throw new NetnsPolicyIncompatibleError(
      "strip_resource_types_unsupported",
      "netns_tap does not inspect HTTP requests at the network layer and cannot enforce stripResourceTypes; use default vsock_connect transport",
    );
  }
  if (policy.maxBytes !== undefined) {
    throw new NetnsPolicyIncompatibleError(
      "max_bytes_unsupported",
      "netns_tap does not enforce HTTP response byte budgets (maxBytes); use default vsock_connect transport",
    );
  }
  if (policy.followOffsiteRedirects === false) {
    throw new NetnsPolicyIncompatibleError(
      "follow_offsite_redirects_unsupported",
      "netns_tap does not inspect HTTP redirects and cannot enforce followOffsiteRedirects: false; use default vsock_connect transport",
    );
  }

  const specificOrigins = (policy.allowedOrigins ?? [])
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0 && entry !== "*");

  if (specificOrigins.length > 0) {
    if (!allowIpOnly) {
      throw new NetnsPolicyIncompatibleError(
        "allowed_origins_requires_vsock_or_opt_in",
        "netns_tap enforces DNS+IP port 80/443 filtering rather than exact HTTP Origin (scheme/port/Host/shared-CDN) isolation; use default vsock_connect transport or explicitly set netnsTap.allowIpOnlyDomainPolicy: true",
      );
    }

    for (const rawOrigin of specificOrigins) {
      let parsed: URL;
      try {
        parsed = new URL(rawOrigin);
      } catch {
        throw new NetnsPolicyIncompatibleError(
          "invalid_allowed_origin",
          `netns_tap cannot parse allowedOrigins entry "${rawOrigin}"`,
        );
      }
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
        throw new NetnsPolicyIncompatibleError(
          "origin_scheme_unsupported",
          `netns_tap cannot enforce non-HTTP(S) scheme in allowedOrigins entry "${rawOrigin}"; use default vsock_connect transport`,
        );
      }
      if (parsed.port !== "") {
        const expectedDefaultPort = parsed.protocol === "https:" ? "443" : "80";
        if (parsed.port !== expectedDefaultPort) {
          throw new NetnsPolicyIncompatibleError(
            "origin_port_unsupported",
            `netns_tap locks outbound traffic to standard ports 80/443 and cannot enforce custom port in "${rawOrigin}"; use default vsock_connect transport`,
          );
        }
      }
      if ((parsed.pathname !== "" && parsed.pathname !== "/") || parsed.search !== "" || parsed.hash !== "") {
        throw new NetnsPolicyIncompatibleError(
          "origin_path_unsupported",
          `netns_tap cannot enforce path/query/fragment restrictions in allowedOrigins entry "${rawOrigin}"; use default vsock_connect transport`,
        );
      }
    }
  }

  const specificHosts = (policy.allowedHosts ?? [])
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0 && entry !== "*");

  if (specificHosts.length > 0) {
    if (!allowIpOnly) {
      throw new NetnsPolicyIncompatibleError(
        "allowed_hosts_requires_vsock_or_opt_in",
        "netns_tap enforces DNS+IP filtering and cannot isolate virtual hosts sharing a CDN IP for allowedHosts; use default vsock_connect transport or explicitly set netnsTap.allowIpOnlyDomainPolicy: true",
      );
    }
    for (const host of specificHosts) {
      if (host.includes(":") || host.includes("/")) {
        throw new NetnsPolicyIncompatibleError(
          "invalid_allowed_host",
          `netns_tap allowedHosts entry "${host}" must be a bare hostname without port or path`,
        );
      }
    }
  }
}

/**
 * Deterministically allocates a non-overlapping `/30` subnet inside `10.200.0.0/16`
 * for `slot` (`0..16383`).
 *
 * - Slots `0..255` map cleanly to `10.200.<slot>.0/30` (gateway `10.200.<slot>.1`, guest `10.200.<slot>.2`).
 * - Slots `256..16383` map to `10.200.<slot % 256>.<floor(slot / 256) * 4>/30`.
 * - Transit veth links (used across all upstream modes for DNS + constrained underlay) map identically inside `10.201.0.0/16`.
 */
export function allocateNetnsSlotSubnet(slot: number, mtu = DEFAULT_NETNS_MTU): NetnsSubnetAllocation {
  if (!Number.isInteger(slot) || slot < 0 || slot >= MAX_NETNS_SLOTS) {
    throw new RangeError(`netns slot must be an integer in [0, ${MAX_NETNS_SLOTS - 1}], got ${slot}`);
  }
  const safeMtu = Math.max(576, Math.min(9000, Math.floor(mtu)));
  const hi = slot % 256;
  const lo = Math.floor(slot / 256) * 4;
  const macHi = ((slot >> 8) & 0xff).toString(16).padStart(2, "0");
  const macLo = (slot & 0xff).toString(16).padStart(2, "0");

  return {
    slot,
    cidr: `10.200.${hi}.${lo}/30`,
    prefixLen: 30,
    networkIp: `10.200.${hi}.${lo}`,
    gatewayIp: `10.200.${hi}.${lo + 1}`,
    guestIp: `10.200.${hi}.${lo + 2}`,
    broadcastIp: `10.200.${hi}.${lo + 3}`,
    transitCidr: `10.201.${hi}.${lo}/30`,
    transitHostIp: `10.201.${hi}.${lo + 1}`,
    transitNetnsIp: `10.201.${hi}.${lo + 2}`,
    netnsName: `belljar-vm-${slot}`,
    nftTableName: `belljar_vm_${slot}`,
    hostNftTableName: `belljar_host_${slot}`,
    // Linux IFNAMSIZ is 16 bytes (15 chars + NUL); all names below stay <= 10 chars.
    tapName: `ptap${slot}`,
    vethHostName: `pvh${slot}`,
    vethNetnsName: `pvn${slot}`,
    wgInterfaceName: `pwg${slot}`,
    tunInterfaceName: `ptun${slot}`,
    guestMac: `02:50:45:4c:${macHi}:${macLo}`,
    mtu: safeMtu,
  };
}

/**
 * Tracks live netns slot indices so concurrent microVMs never overlap subnets or device names. Slots are
 * handed out round-robin so a just-released slot is not reused while stale conntrack or ARP state from its
 * last tenant may still linger.
 */
export class NetnsSlotAllocator {
  private readonly inUse = new Set<number>();
  private next = 0;

  allocate(mtu = DEFAULT_NETNS_MTU): NetnsSubnetAllocation {
    for (let i = 0; i < MAX_NETNS_SLOTS; i++) {
      const slot = (this.next + i) % MAX_NETNS_SLOTS;
      if (!this.inUse.has(slot)) {
        this.inUse.add(slot);
        this.next = (slot + 1) % MAX_NETNS_SLOTS;
        return allocateNetnsSlotSubnet(slot, mtu);
      }
    }
    throw new Error(`Exhausted all ${MAX_NETNS_SLOTS} netns /30 slots`);
  }

  isInUse(slot: number): boolean {
    return this.inUse.has(slot);
  }

  release(slot: number): void {
    this.inUse.delete(slot);
  }

  get activeCount(): number {
    return this.inUse.size;
  }
}
