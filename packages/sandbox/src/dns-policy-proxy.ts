import net from "node:net";
import type { EgressPolicy } from "@belljar/contracts";
import { isLoopbackIp, isPrivateOrReservedIp } from "@belljar/engine";
import {
  DNS_CLASS_IN,
  DNS_QTYPE,
  DNS_RCODE,
  type DnsAnswerRecord,
  encodeDnsResponse,
  encodeHeaderOnlyResponse,
  parseDnsQuery,
} from "./dns-packet.ts";
import {
  createUpstreamUdpDnsResolver,
  type DnsResolver,
  type DnsResolverResult,
  defaultNodeDnsResolver,
  evaluateDnsPolicy,
  extractErrorCode,
} from "./dns-resolver.ts";

export {
  DNS_CLASS_IN,
  DNS_QTYPE,
  DNS_RCODE,
  decodeDnsName,
  encodeDnsQuery,
  encodeDnsResponse,
  parseDnsQuery,
  parseDnsResponse,
} from "./dns-packet.ts";
export {
  createUpstreamUdpDnsResolver,
  evaluateDnsPolicy,
  validateUpstreamDnsResponse,
} from "./dns-resolver.ts";

export interface DnsPolicyProxyStats {
  queriesReceived: number;
  queriesAllowed: number;
  queriesRefusedPolicy: number;
  queriesRefusedSsrf: number;
  queriesRefusedSealed: number;
  queriesNxdomain: number;
  queriesServfail: number;
  blockedPrivateIps: number;
  allowedIpsInserted: number;
}

export interface DnsPolicyProxyOptions {
  /** Gateway IP to bind (e.g. `10.200.<slot>.1`, or `127.0.0.1` for tests). */
  bindHost: string;
  /** UDP port to bind (default: `53`; pass `0` for an ephemeral port in tests). */
  port?: number;
  /** Egress policy (empty `{}` fails closed; set `allowPublicInternet: true` or `allowedHosts` / `allowedOrigins`). */
  policy?: EgressPolicy;
  /** Start sealed (returns REFUSED for every query until `unseal()` is called). */
  startSealed?: boolean;
  /** Minimum TTL (seconds) clamped onto answers and nftables sets (default: 30). */
  minTtlSeconds?: number;
  /** Maximum TTL (seconds) clamped onto answers and nftables sets (default: 300). */
  maxTtlSeconds?: number;
  /** Default TTL (seconds) when resolver omits TTL (default: 60). */
  defaultTtlSeconds?: number;
  /** Pluggable DNS resolver (defaults to `node:dns/promises` `resolve4`/`resolve6` or `upstreamDns`). */
  resolver?: DnsResolver;
  /** Optional upstream UDP DNS forwarder (used when `resolver` is not supplied). */
  upstreamDns?: { host: string; port?: number; timeoutMs?: number };
  /**
   * Atomic hook awaited BEFORE the DNS response is sent to the guest.
   * Must add the resolved public IPs to the per-VM `nftables` `@allowed_v4` / `@allowed_v6` timed sets.
   * If this callback throws, the proxy fails closed with `SERVFAIL` and never sends the answer IPs.
   */
  onAllowIps?: (ips: readonly string[], ttlSeconds: number) => Promise<void> | void;
  /**
   * Optional re-flush hook invoked if `seal()` or `close()` occurred while `onAllowIps` was in flight,
   * ensuring any address inserted mid-race is immediately evicted before returning `REFUSED`.
   */
  onSealedPostInsert?: () => Promise<void> | void;
}

/**
 * Host-side per-VM RFC 1035 UDP DNS policy proxy.
 *
 * Enforces Belljar's `EgressPolicy`, strips/blocks every private, reserved, or loopback IP
 * (`isPrivateOrReservedIp` / `isLoopbackIp` from `@belljar/engine`), and awaits
 * `onAllowIps(publicIps, ttlSeconds)` atomically BEFORE sending the DNS reply to guest Chrome.
 */
export class DnsPolicyProxy {
  readonly bindHost: string;
  readonly port: number;
  private readonly socket: Bun.udp.Socket<"buffer">;
  private policy: EgressPolicy;
  private readonly minTtlSeconds: number;
  private readonly maxTtlSeconds: number;
  private readonly defaultTtlSeconds: number;
  private readonly resolver: DnsResolver;
  private readonly onAllowIps?: (ips: readonly string[], ttlSeconds: number) => Promise<void> | void;
  private readonly onSealedPostInsert?: () => Promise<void> | void;
  private sealed: boolean;
  private sealGeneration = 0;
  private closed = false;
  private readonly _stats: DnsPolicyProxyStats = {
    queriesReceived: 0,
    queriesAllowed: 0,
    queriesRefusedPolicy: 0,
    queriesRefusedSsrf: 0,
    queriesRefusedSealed: 0,
    queriesNxdomain: 0,
    queriesServfail: 0,
    blockedPrivateIps: 0,
    allowedIpsInserted: 0,
  };

  private constructor(socket: Bun.udp.Socket<"buffer">, options: DnsPolicyProxyOptions) {
    this.socket = socket;
    this.bindHost = socket.hostname;
    this.port = socket.port;
    this.policy = options.policy ?? {};
    this.minTtlSeconds = Math.max(1, Math.floor(options.minTtlSeconds ?? 30));
    this.maxTtlSeconds = Math.max(this.minTtlSeconds, Math.floor(options.maxTtlSeconds ?? 300));
    this.defaultTtlSeconds = Math.max(
      this.minTtlSeconds,
      Math.min(this.maxTtlSeconds, Math.floor(options.defaultTtlSeconds ?? 60)),
    );
    this.resolver =
      options.resolver ??
      (options.upstreamDns
        ? createUpstreamUdpDnsResolver(
            options.upstreamDns.host,
            options.upstreamDns.port ?? 53,
            options.upstreamDns.timeoutMs ?? 3_000,
          )
        : defaultNodeDnsResolver);
    this.onAllowIps = options.onAllowIps;
    this.onSealedPostInsert = options.onSealedPostInsert;
    this.sealed = Boolean(options.startSealed);
  }

  static async start(options: DnsPolicyProxyOptions): Promise<DnsPolicyProxy> {
    let proxyRef: DnsPolicyProxy | undefined;
    const socket = await Bun.udpSocket({
      hostname: options.bindHost,
      port: options.port ?? 53,
      socket: {
        data(_sock, buf, clientPort, clientAddress) {
          if (!proxyRef) return;
          const packet = new Uint8Array(buf.byteLength);
          packet.set(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
          void proxyRef.handleDatagram(packet, clientPort, clientAddress);
        },
        error() {
          // Swallow transient socket errors during teardown.
        },
      },
    });
    proxyRef = new DnsPolicyProxy(socket, options);
    return proxyRef;
  }

  get stats(): DnsPolicyProxyStats {
    return { ...this._stats };
  }

  get isClosed(): boolean {
    return this.closed;
  }

  get generation(): number {
    return this.sealGeneration;
  }

  setPolicy(policy: EgressPolicy): void {
    this.policy = policy;
  }

  seal(): void {
    this.sealed = true;
    this.sealGeneration += 1;
  }

  unseal(): void {
    if (!this.closed) {
      this.sealGeneration += 1;
      this.sealed = false;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.sealed = true;
    this.sealGeneration += 1;
    this.socket.close();
  }

  /**
   * Processes a single RFC 1035 query packet and returns the encoded response bytes.
   * Exposed for direct unit testing without UDP I/O as well as invoked by the UDP socket handler.
   */
  async processQueryPacket(packet: Uint8Array): Promise<Uint8Array | null> {
    if (packet.length < 12) return null;
    this._stats.queriesReceived += 1;

    const query = parseDnsQuery(packet);
    if (!query || query.isResponse || query.questions.length === 0) {
      return encodeHeaderOnlyResponse(packet, DNS_RCODE.FORMERR);
    }

    if (query.opcode !== 0) {
      return encodeDnsResponse(query, { rcode: DNS_RCODE.NOTIMP });
    }

    if (this.sealed || this.closed) {
      this._stats.queriesRefusedSealed += 1;
      return encodeDnsResponse(query, { rcode: DNS_RCODE.REFUSED });
    }

    const question = query.questions[0];
    if (!question) {
      return encodeHeaderOnlyResponse(packet, DNS_RCODE.FORMERR);
    }
    if (question.qclass !== DNS_CLASS_IN) {
      this._stats.queriesRefusedPolicy += 1;
      return encodeDnsResponse(query, { rcode: DNS_RCODE.REFUSED });
    }

    const decision = evaluateDnsPolicy(question.name, this.policy);
    if (!decision.allowed) {
      this._stats.queriesRefusedPolicy += 1;
      return encodeDnsResponse(query, { rcode: DNS_RCODE.REFUSED });
    }

    if (question.qtype !== DNS_QTYPE.A && question.qtype !== DNS_QTYPE.AAAA) {
      // Allowed domain, unsupported RR type (e.g. HTTPS/SVCB): return NODATA so Chrome proceeds with A/AAAA.
      return encodeDnsResponse(query, { rcode: DNS_RCODE.NOERROR, answers: [] });
    }

    const gen = this.sealGeneration;
    const rrKind = question.qtype === DNS_QTYPE.AAAA ? "AAAA" : "A";
    let resolved: DnsResolverResult;
    try {
      resolved = await this.resolver(decision.normalizedName, rrKind);
    } catch (err) {
      if (this.sealed || this.closed || this.sealGeneration !== gen) {
        this._stats.queriesRefusedSealed += 1;
        return encodeDnsResponse(query, { rcode: DNS_RCODE.REFUSED });
      }
      const code = extractErrorCode(err);
      if (code === "ENOTFOUND" || code === "NXDOMAIN") {
        this._stats.queriesNxdomain += 1;
        return encodeDnsResponse(query, { rcode: DNS_RCODE.NXDOMAIN });
      }
      if (code === "ENODATA") {
        return encodeDnsResponse(query, { rcode: DNS_RCODE.NOERROR, answers: [] });
      }
      this._stats.queriesServfail += 1;
      return encodeDnsResponse(query, { rcode: DNS_RCODE.SERVFAIL });
    }

    if (this.sealed || this.closed || this.sealGeneration !== gen) {
      this._stats.queriesRefusedSealed += 1;
      return encodeDnsResponse(query, { rcode: DNS_RCODE.REFUSED });
    }

    const candidates = resolved.ips;
    if (candidates.length === 0) {
      return encodeDnsResponse(query, { rcode: DNS_RCODE.NOERROR, answers: [] });
    }

    const publicIps: string[] = [];
    for (const rawIp of candidates) {
      const ip = rawIp.trim();
      const expectedFamily = rrKind === "AAAA" ? 6 : 4;
      if (net.isIP(ip) !== expectedFamily) {
        this._stats.blockedPrivateIps += 1;
        continue;
      }
      if (isPrivateOrReservedIp(ip) || isLoopbackIp(ip)) {
        this._stats.blockedPrivateIps += 1;
        continue;
      }
      publicIps.push(ip);
    }

    if (publicIps.length === 0) {
      // Every resolved IP was private, reserved, or loopback -> SSRF blocked!
      this._stats.queriesRefusedSsrf += 1;
      return encodeDnsResponse(query, { rcode: DNS_RCODE.REFUSED });
    }

    const rawTtl =
      resolved.ttlSeconds !== undefined && Number.isFinite(resolved.ttlSeconds)
        ? Math.floor(resolved.ttlSeconds)
        : this.defaultTtlSeconds;
    const ttlSeconds = Math.max(this.minTtlSeconds, Math.min(this.maxTtlSeconds, rawTtl));

    // Fence check BEFORE inserting into nftables sets: if sealed/cycled during resolution, refuse without inserting.
    if (this.sealed || this.closed || this.sealGeneration !== gen) {
      this._stats.queriesRefusedSealed += 1;
      return encodeDnsResponse(query, { rcode: DNS_RCODE.REFUSED });
    }

    // CRITICAL: atomically populate nftables @allowed_v4/@allowed_v6 BEFORE replying to guest Chrome!
    if (this.onAllowIps) {
      try {
        await this.onAllowIps(publicIps, ttlSeconds);
      } catch {
        if (this.sealed || this.closed || this.sealGeneration !== gen) {
          this._stats.queriesRefusedSealed += 1;
          return encodeDnsResponse(query, { rcode: DNS_RCODE.REFUSED });
        }
        this._stats.queriesServfail += 1;
        return encodeDnsResponse(query, { rcode: DNS_RCODE.SERVFAIL });
      }
    }

    // Fence check RIGHT AFTER onAllowIps: if sealed mid-flight, trigger immediate re-flush and return REFUSED!
    if (this.sealed || this.closed || this.sealGeneration !== gen) {
      if (this.onSealedPostInsert) {
        try {
          await this.onSealedPostInsert();
        } catch {
          // best-effort re-flush; seal_gate drop remains enforced at priority -10
        }
      }
      this._stats.queriesRefusedSealed += 1;
      return encodeDnsResponse(query, { rcode: DNS_RCODE.REFUSED });
    }

    this._stats.queriesAllowed += 1;
    this._stats.allowedIpsInserted += publicIps.length;
    const answers: DnsAnswerRecord[] = publicIps.map((ip) => ({
      name: question.name,
      type: question.qtype,
      classCode: DNS_CLASS_IN,
      ttl: ttlSeconds,
      address: ip,
    }));
    return encodeDnsResponse(query, { rcode: DNS_RCODE.NOERROR, answers });
  }

  private async handleDatagram(packet: Uint8Array, clientPort: number, clientAddress: string): Promise<void> {
    let reply: Uint8Array | null = null;
    try {
      reply = await this.processQueryPacket(packet);
    } catch {
      if (packet.length >= 12) {
        reply = encodeHeaderOnlyResponse(packet, DNS_RCODE.FORMERR);
      }
    }
    if (!reply || this.closed) return;
    try {
      this.socket.send(reply, clientPort, clientAddress);
    } catch {
      // ignore send errors during teardown
    }
  }
}
