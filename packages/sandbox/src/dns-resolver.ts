// SPDX-License-Identifier: Apache-2.0
import { randomBytes } from "node:crypto";
import { resolve4, resolve6 } from "node:dns/promises";
import net from "node:net";
import { debuglog } from "node:util";
import type { EgressPolicy } from "@belljar/contracts";
import { hostMatchesPattern, parseIpv4Octets, parseIpv6Bytes } from "@belljar/engine/internal";
import * as Dns from "./dns-packet.ts";

export interface DnsPolicyDecision {
  readonly allowed: boolean;
  readonly normalizedName: string;
  readonly reason?: string;
}

export interface DnsResolverResult {
  readonly ips: readonly string[];
  readonly ttlSeconds?: number;
}

export type DnsResolver = (hostname: string, qtype: "A" | "AAAA") => Promise<DnsResolverResult>;

function isValidDnsHostname(hostname: string): boolean {
  if (!hostname || hostname.length > Dns.MAX_DNS_NAME_LENGTH) return false;
  // Reject raw IPv4 / IPv6 literals
  if (net.isIP(hostname) !== 0 || hostname.includes(":")) return false;
  if (/^\d+(?:\.\d+){0,3}$/.test(hostname)) return false;

  const labels = hostname.split(".");
  if (labels.length === 0) return false;
  for (const label of labels) {
    if (label.length === 0 || label.length > Dns.MAX_DNS_LABEL_LENGTH) return false;
    if (!Dns.DNS_LABEL_RE.test(label)) return false;
  }
  return true;
}

function isReservedDomainName(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname === "local" ||
    hostname.endsWith(".local") ||
    hostname === "internal" ||
    hostname.endsWith(".internal") ||
    hostname === "localdomain" ||
    hostname.endsWith(".localdomain") ||
    hostname === "home.arpa" ||
    hostname.endsWith(".home.arpa")
  );
}

function normalizeDnsName(raw: string): string {
  return raw.trim().toLowerCase().replace(/\.+$/, "");
}

function originMatchesHostname(rawOrigin: string, hostname: string): boolean {
  const trimmed = rawOrigin.trim();
  if (!trimmed) return false;
  if (trimmed === "*") return true;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    const originHost = parsed.hostname
      .replace(/^\[|\]$/g, "")
      .replace(/\.+$/, "")
      .toLowerCase();
    return originHost.length > 0 && originHost === hostname;
  } catch {
    return false;
  }
}

/**
 * Evaluates a queried DNS domain name against Belljar's `EgressPolicy` (`allowedHosts` /
 * `allowedOrigins` / `allowPublicInternet`), matching `HostEgressBroker` fail-closed semantics:
 * - Always rejects invalid names, raw IP literals, `localhost`, `.local`, `.internal`, `.localdomain`, `home.arpa`.
 * - Empty policy `{}` denies all resolution.
 * - Only `allowPublicInternet: true` or a matching `allowedHosts` / `allowedOrigins` rule permits resolution.
 */
export function evaluateDnsPolicy(rawQname: string, policy: EgressPolicy = {}): DnsPolicyDecision {
  const normalizedName = normalizeDnsName(rawQname);
  if (!isValidDnsHostname(normalizedName)) {
    return { allowed: false, normalizedName, reason: "invalid_or_ip_literal_qname" };
  }
  if (isReservedDomainName(normalizedName)) {
    return { allowed: false, normalizedName, reason: "reserved_domain_blocked" };
  }
  if (policy.allowPublicInternet === true) {
    return { allowed: true, normalizedName };
  }

  const matchesOrigin = (policy.allowedOrigins ?? []).some((origin) =>
    originMatchesHostname(origin, normalizedName),
  );
  const matchesHost = (policy.allowedHosts ?? []).some((pattern) =>
    hostMatchesPattern(normalizedName, pattern),
  );
  if (matchesOrigin || matchesHost) {
    return { allowed: true, normalizedName };
  }

  return {
    allowed: false,
    normalizedName,
    reason: policy.allowPublicInternet === false ? "public_internet_disabled" : "domain_not_allowed",
  };
}

function canonicalIpKey(rawAddr: string): string {
  const trimmed = rawAddr
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  const v4 = parseIpv4Octets(trimmed);
  if (v4) return v4.join(".");
  const v6 = parseIpv6Bytes(trimmed);
  if (v6) {
    if (v6.slice(0, 10).every((b) => b === 0) && v6[10] === 0xff && v6[11] === 0xff) {
      return `${v6[12]}.${v6[13]}.${v6[14]}.${v6[15]}`;
    }
    return Buffer.from(v6).toString("hex");
  }
  return trimmed;
}

export type ValidatedUpstreamDnsResponse =
  | { readonly kind: "nxdomain" }
  | { readonly kind: "error"; readonly rcode: number }
  | { readonly kind: "ok"; readonly ips: readonly string[]; readonly ttlSeconds?: number };

/**
 * Strictly validates an upstream DNS response against the original query:
 * - Matching TxID, `QR === 1`, standard `OPCODE === 0`, `QDCOUNT >= 1`
 * - Exact matching QNAME (case-insensitive), QTYPE, and QCLASS (`IN`)
 * - All Answer records (`CNAME`, `A`, `AAAA`) must have `CLASS === IN` and belong to
 *   the queried name or a valid CNAME chain rooted at the queried name.
 *
 * Returns `null` when the packet is unrelated or forged so the caller ignores it
 * rather than settling the pending query.
 */
export function validateUpstreamDnsResponse(
  parsed: Dns.ParsedDnsResponse,
  expected: { txId: number; qname: string; qtype: number },
): ValidatedUpstreamDnsResponse | null {
  if (parsed.id !== expected.txId) return null;
  if (!parsed.isResponse) return null;
  if (parsed.opcode !== 0) return null;
  if (parsed.qdcount < 1 || parsed.questions.length < 1) return null;

  const expectedName = normalizeDnsName(expected.qname);
  const question = parsed.questions[0];
  if (!question) return null;
  if (normalizeDnsName(question.name) !== expectedName) return null;
  if (question.qtype !== expected.qtype) return null;
  if (question.qclass !== Dns.DNS_CLASS_IN) return null;

  if (parsed.rcode === Dns.DNS_RCODE.NXDOMAIN) {
    return { kind: "nxdomain" };
  }
  if (parsed.rcode !== Dns.DNS_RCODE.NOERROR) {
    return { kind: "error", rcode: parsed.rcode };
  }

  const validOwners = new Set<string>([expectedName]);
  const usedCnameTtls: number[] = [];

  for (const cname of parsed.cnames) {
    if (cname.classCode !== Dns.DNS_CLASS_IN) return null;
  }

  for (let pass = 0; pass < 16; pass++) {
    let progressed = false;
    for (const cname of parsed.cnames) {
      const owner = normalizeDnsName(cname.name);
      const target = normalizeDnsName(cname.target);
      if (validOwners.has(owner) && target.length > 0 && !validOwners.has(target)) {
        validOwners.add(target);
        if (cname.ttl > 0) usedCnameTtls.push(cname.ttl);
        progressed = true;
      }
    }
    if (!progressed) break;
  }

  for (const cname of parsed.cnames) {
    if (!validOwners.has(normalizeDnsName(cname.name))) {
      return null;
    }
  }

  const matching: Dns.DnsAnswerRecord[] = [];
  for (const ans of parsed.answers) {
    if (ans.classCode !== Dns.DNS_CLASS_IN) return null;
    if (!validOwners.has(normalizeDnsName(ans.name))) return null;
    if (ans.type === expected.qtype) {
      matching.push(ans);
    }
  }

  let minTtl = Number.POSITIVE_INFINITY;
  for (const ans of matching) {
    if (ans.ttl > 0) minTtl = Math.min(minTtl, ans.ttl);
  }
  for (const cnameTtl of usedCnameTtls) {
    if (cnameTtl > 0) minTtl = Math.min(minTtl, cnameTtl);
  }

  return {
    kind: "ok",
    ips: matching.map((a) => a.address),
    ...(Number.isFinite(minTtl) ? { ttlSeconds: minTtl } : {}),
  };
}

/** Creates a hardened upstream UDP DNS forwarder resolver for `A` / `AAAA` records. */
export function createUpstreamUdpDnsResolver(host: string, port = 53, timeoutMs = 3_000): DnsResolver {
  return async (hostname: string, qtype: "A" | "AAAA"): Promise<DnsResolverResult> => {
    const qtypeCode = qtype === "AAAA" ? Dns.DNS_QTYPE.AAAA : Dns.DNS_QTYPE.A;
    let resolvedHost = host.trim();
    if (net.isIP(resolvedHost) === 0) {
      const ips = await resolve4(resolvedHost);
      const first = ips[0];
      if (!first) {
        throw new Error(`Unable to resolve upstream DNS host "${host}"`);
      }
      resolvedHost = first;
    }
    const expectedIp = canonicalIpKey(resolvedHost);
    const txId = randomBytes(2).readUInt16BE(0);
    const wire = Dns.encodeDnsQuery({ id: txId, name: hostname, qtype: qtypeCode, rd: true });

    return new Promise<DnsResolverResult>((resolvePromise, rejectPromise) => {
      let settled = false;
      let socketClosed = false;
      let clientSocket: Bun.udp.ConnectedSocket<"buffer"> | undefined;
      const closeSocket = (sock?: { close(): void }) => {
        if (socketClosed) return;
        const target = sock ?? clientSocket;
        if (!target) return;
        socketClosed = true;
        try {
          target.close();
        } catch {
          // ignore close errors during cleanup

          debuglog("belljar")("dns-resolver: Resolver socket already closed");
        }
      };

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        closeSocket();
        rejectPromise(new Error(`Upstream DNS timeout for ${hostname} (${qtype})`));
      }, timeoutMs);
      timer.unref?.();

      void Bun.udpSocket({
        connect: { hostname: resolvedHost, port },
        socket: {
          data(sock, buf, senderPort, senderAddr) {
            if (settled) return;
            if (senderPort !== port || canonicalIpKey(senderAddr) !== expectedIp) {
              return;
            }
            const parsed = Dns.parseDnsResponse(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
            if (!parsed) return;
            const validated = validateUpstreamDnsResponse(parsed, {
              txId,
              qname: hostname,
              qtype: qtypeCode,
            });
            if (!validated) return;

            settled = true;
            clearTimeout(timer);
            closeSocket(sock);
            if (validated.kind === "nxdomain") {
              const err = new Error(`NXDOMAIN: ${hostname}`) as Error & { code?: string };
              err.code = "ENOTFOUND";
              rejectPromise(err);
              return;
            }
            if (validated.kind === "error") {
              rejectPromise(new Error(`Upstream DNS returned RCODE=${validated.rcode} for ${hostname}`));
              return;
            }
            resolvePromise({
              ips: validated.ips,
              ...(validated.ttlSeconds !== undefined ? { ttlSeconds: validated.ttlSeconds } : {}),
            });
          },
          error(sock, err) {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            closeSocket(sock);
            rejectPromise(err);
          },
        },
      })
        .then((sock) => {
          if (settled) {
            closeSocket(sock);
            return;
          }
          clientSocket = sock;
          sock.send(wire);
        })
        .catch((err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          closeSocket();
          rejectPromise(err);
        });
    });
  };
}

export async function defaultNodeDnsResolver(
  hostname: string,
  qtype: "A" | "AAAA",
): Promise<DnsResolverResult> {
  const records =
    qtype === "AAAA" ? await resolve6(hostname, { ttl: true }) : await resolve4(hostname, { ttl: true });
  const minTtl = records.reduce(
    (acc, rec) => (rec.ttl > 0 ? Math.min(acc, rec.ttl) : acc),
    Number.POSITIVE_INFINITY,
  );
  return {
    ips: records.map((r) => r.address),
    ...(Number.isFinite(minTtl) ? { ttlSeconds: minTtl } : {}),
  };
}

export function extractErrorCode(err: unknown): string | undefined {
  if (err && typeof err === "object" && "code" in err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === "string") return code;
  }
  return undefined;
}
