// SPDX-License-Identifier: Apache-2.0
import { lookup as dnsLookup } from "node:dns/promises";
import net from "node:net";
import type { EgressPolicy } from "@belljar/contracts";
import { formatAuthorityHost, isLoopbackIp, isPrivateOrReservedIp, parseIpv6Bytes } from "./ip.ts";

const CREDENTIAL_HEADER =
  /^(?:cookie|set-cookie)$|(?:token|secret|key|session|password|passwd|credential|auth(?!ors?(?![a-z]))|csrf|xsrf|jwt|bearer|signature)/i;

/** The one rule for which header values never leave Belljar: receipts, captured requests, exports, recordings. */
export const isCredentialHeader = (name: string): boolean => CREDENTIAL_HEADER.test(name);

const URL_BEARING_HEADER_NAMES = new Set(["location", "referer", "referrer"]);

const REDACTED_QUERY_PARAM_PATTERN =
  /(?:token|secret|api[-_]?key|password|passwd|session|credential)|^(?:key|auth|sig|signature|cookie|code|state|id_token|access_token|refresh_token|client_secret)$/i;

export function redactHeaders(
  headers: Record<string, string | string[] | undefined>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [rawKey, rawValue] of Object.entries(headers)) {
    if (rawValue === undefined) continue;
    const key = rawKey.toLowerCase();
    if (isCredentialHeader(key)) {
      out[key] = "[REDACTED]";
      continue;
    }
    if (URL_BEARING_HEADER_NAMES.has(key)) {
      out[key] = Array.isArray(rawValue) ? rawValue.map((v) => redactUrl(v)).join(", ") : redactUrl(rawValue);
      continue;
    }
    out[key] = Array.isArray(rawValue) ? rawValue.join(", ") : rawValue;
  }
  return out;
}

export function redactUrl(rawUrl: string): string {
  const formatRedacted = (parsed: URL, relative: boolean): string => {
    if (parsed.username || parsed.password) {
      parsed.username = "";
      parsed.password = "";
    }
    const redactedHash = parsed.hash.length > 1 ? "#REDACTED" : "";
    const prefix = relative ? parsed.pathname : `${parsed.origin}${parsed.pathname}`;
    if (parsed.searchParams.size === 0) {
      return `${prefix}${redactedHash}`;
    }
    const sanitized = new URLSearchParams();
    for (const [k, v] of parsed.searchParams.entries()) {
      if (REDACTED_QUERY_PARAM_PATTERN.test(k)) {
        sanitized.append(k, "[REDACTED]");
      } else {
        sanitized.append(k, v);
      }
    }
    const qs = sanitized.toString();
    return `${prefix}${qs ? `?${qs}` : ""}${redactedHash}`;
  };

  try {
    return formatRedacted(new URL(rawUrl), false);
  } catch {
    try {
      return formatRedacted(new URL(rawUrl, "http://belljar.invalid"), true);
    } catch {
      return rawUrl;
    }
  }
}

export interface ParsedTarget {
  protocol: "http:" | "https:";
  hostname: string;
  port: number;
  origin: string;
  hostPort: string;
}

export function parseTargetUrl(rawUrl: string): ParsedTarget | null {
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    const port = url.port ? Number.parseInt(url.port, 10) : url.protocol === "https:" ? 443 : 80;
    const hostname = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    return {
      protocol: url.protocol,
      hostname,
      port,
      origin: url.origin.toLowerCase(),
      hostPort: `${hostname}:${port}`,
    };
  } catch {
    return null;
  }
}

/**
 * Whether going from `from` to `to` leaves the site. A site sending visitors from http to its own https address
 * does not, though the origin changes; that address must still be allowed like any other.
 */
export function leavesSite(from: ParsedTarget, to: ParsedTarget): boolean {
  if (from.origin === to.origin) return false;
  const toOwnHttps =
    from.protocol === "http:" && from.port === 80 && to.protocol === "https:" && to.port === 443;
  return !(toOwnHttps && from.hostname === to.hostname);
}

export function parseConnectAuthority(authority: string): ParsedTarget | null {
  const trimmed = authority.trim();
  let hostname: string;
  let portStr: string;
  if (trimmed.startsWith("[")) {
    const closeIdx = trimmed.indexOf("]");
    if (closeIdx === -1 || trimmed[closeIdx + 1] !== ":") return null;
    hostname = trimmed.slice(1, closeIdx).toLowerCase();
    portStr = trimmed.slice(closeIdx + 2);
  } else {
    const colonIdx = trimmed.lastIndexOf(":");
    if (colonIdx === -1) return null;
    hostname = trimmed.slice(0, colonIdx).toLowerCase();
    portStr = trimmed.slice(colonIdx + 1);
  }
  if (!/^[1-9]\d{0,4}$/.test(portStr)) return null;
  const port = Number.parseInt(portStr, 10);
  if (!hostname || !Number.isInteger(port) || port <= 0 || port > 65535) return null;
  const hostForOrigin = formatAuthorityHost(hostname);
  const origin = port === 443 ? `https://${hostForOrigin}` : `https://${hostForOrigin}:${port}`;
  return {
    protocol: "https:",
    hostname,
    port,
    origin,
    hostPort: `${hostForOrigin}:${port}`,
  };
}

export function hostMatchesPattern(hostname: string, pattern: string): boolean {
  const norm = pattern.trim().toLowerCase();
  if (!norm) return false;
  if (norm === "*") return hostname.length > 0;
  if (norm.startsWith("*.")) {
    const suffix = norm.slice(2);
    return hostname === suffix || hostname.endsWith(`.${suffix}`);
  }
  return hostname === norm;
}

function originMatchesTarget(allowedOrigin: string, target: ParsedTarget, isConnect: boolean): boolean {
  const parsed = parseTargetUrl(allowedOrigin);
  if (!parsed) return false;
  if (isConnect) {
    return parsed.hostname === target.hostname && parsed.port === target.port;
  }
  return parsed.origin === target.origin;
}

export interface EgressDecision {
  allowed: boolean;
  reason?: string;
  loopbackAuthorized?: boolean;
}

export function evaluateTargetPolicy(
  target: ParsedTarget,
  policy: EgressPolicy,
  isConnect: boolean,
): EgressDecision {
  const loopbackAuthorized = (policy.allowLoopbackOrigins ?? []).some((o) =>
    originMatchesTarget(o, target, isConnect),
  );
  if (loopbackAuthorized) {
    return { allowed: true, loopbackAuthorized: true };
  }

  const isIpLiteral = net.isIP(target.hostname) !== 0 || parseIpv6Bytes(target.hostname) !== null;
  if (isIpLiteral && isPrivateOrReservedIp(target.hostname) && !policy.allowPrivateIps) {
    return { allowed: false, reason: "ssrf_private_ip_blocked" };
  }

  if (policy.allowPublicInternet) {
    return { allowed: true, loopbackAuthorized: false };
  }

  const matchesOrigin = (policy.allowedOrigins ?? []).some(
    (o) => o.trim() === "*" || originMatchesTarget(o, target, isConnect),
  );
  const matchesHost = (policy.allowedHosts ?? []).some((h) => hostMatchesPattern(target.hostname, h));

  if (!matchesOrigin && !matchesHost) {
    return { allowed: false, reason: "origin_not_allowed" };
  }
  return { allowed: true, loopbackAuthorized: false };
}

export async function resolveAndValidateTarget(
  target: ParsedTarget,
  policy: EgressPolicy,
  isConnect: boolean,
): Promise<{ allowed: true; ip: string; family: 4 | 6 } | { allowed: false; reason: string }> {
  const decision = evaluateTargetPolicy(target, policy, isConnect);
  if (!decision.allowed) {
    return { allowed: false, reason: decision.reason ?? "origin_not_allowed" };
  }

  let addresses: Array<{ address: string; family: number }>;
  const ipKind = net.isIP(target.hostname);
  if (ipKind !== 0) {
    addresses = [{ address: target.hostname, family: ipKind }];
  } else if (parseIpv6Bytes(target.hostname) !== null) {
    addresses = [{ address: target.hostname, family: 6 }];
  } else {
    try {
      addresses = await dnsLookup(target.hostname, { all: true, verbatim: true });
    } catch {
      return { allowed: false, reason: "dns_resolution_failed" };
    }
  }

  if (addresses.length === 0) {
    return { allowed: false, reason: "dns_resolution_empty" };
  }

  for (const entry of addresses) {
    if (decision.loopbackAuthorized) {
      if (!isLoopbackIp(entry.address)) {
        return { allowed: false, reason: "ssrf_non_loopback_resolved" };
      }
      continue;
    }
    if (!policy.allowPrivateIps && isPrivateOrReservedIp(entry.address)) {
      return { allowed: false, reason: "ssrf_private_ip_blocked" };
    }
  }

  const chosen = addresses[0];
  if (!chosen) {
    return { allowed: false, reason: "dns_resolution_failed" };
  }
  return {
    allowed: true,
    ip: chosen.address,
    family: chosen.family === 6 ? 6 : 4,
  };
}
