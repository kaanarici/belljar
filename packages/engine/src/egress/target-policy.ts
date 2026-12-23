// SPDX-License-Identifier: Apache-2.0
// Which addresses a lease may reach, and what of a request may be shown to anyone.
import type { LookupAddress } from "node:dns";
import dns from "node:dns/promises";
import { setTimeout as delay } from "node:timers/promises";
import type { EgressPolicy } from "@belljar/contracts";
import { ipBytes, isLoopbackIp, isPrivateOrReservedIp } from "@belljar/contracts";

const CREDENTIAL_HEADER =
  /^(?:cookie|set-cookie)$|(?:token|secret|key|session|password|passwd|credential|auth(?!ors?(?![a-z]))|csrf|xsrf|jwt|bearer|signature)/i;
const CREDENTIAL_FIELD =
  /(?:token|secret|api[-_]?key|password|passwd|authorization|cookie|credential|session|credit[-_]?card)|(?:^|[-_])ssn(?:$|[-_])|^(?:key|auth|sig|signature|code|state)$/i;
const URL_HEADER = /^(?:location|referer|referrer)$/;

/** The one rule for which header values never leave Belljar: receipts, captured requests, exports, recordings. */
export const isCredentialHeader = (name: string): boolean => CREDENTIAL_HEADER.test(name);
/** The same for the parameters of a URL and the fields of a body. */
export const isCredentialField = (name: string): boolean => CREDENTIAL_FIELD.test(name);

export function redactHeaders(
  headers: Readonly<Record<string, string | readonly string[] | undefined>>,
): Record<string, string> {
  const shown = Object.entries(headers).flatMap(([rawName, value]) => {
    if (value === undefined) return [];
    const name = rawName.toLowerCase();
    if (isCredentialHeader(name)) return [[name, "[REDACTED]"]];
    const values = typeof value === "string" ? [value] : value;
    return [[name, (URL_HEADER.test(name) ? values.map(redactUrl) : values).join(", ")]];
  });
  return Object.fromEntries(shown);
}

/** The URL without its user, its fragment, and the values of parameters that carry credentials. */
export function redactUrl(raw: string): string {
  const absolute = URL.parse(raw);
  const url = absolute ?? URL.parse(raw, "http://belljar.invalid");
  if (!url) return raw;
  const query = new URLSearchParams();
  for (const [name, value] of url.searchParams)
    query.append(name, isCredentialField(name) ? "[REDACTED]" : value);
  const path = `${absolute ? url.origin : ""}${url.pathname}`;
  return `${path}${query.size ? `?${query}` : ""}${url.hash.length > 1 ? "#REDACTED" : ""}`;
}

export interface ParsedTarget {
  readonly protocol: "http:" | "https:";
  readonly hostname: string;
  readonly port: number;
  readonly origin: string;
}

export function parseTargetUrl(raw: string): ParsedTarget | null {
  const url = URL.parse(raw);
  if (url?.protocol !== "http:" && url?.protocol !== "https:") return null;
  const { protocol, port, origin } = url;
  return {
    protocol,
    hostname: url.hostname.replace(/^\[|\]$/g, "").toLowerCase(),
    port: Number(port) || (protocol === "https:" ? 443 : 80),
    origin: origin.toLowerCase(),
  };
}

/** `host:port`, the port spelled out. */
export const parseConnectAuthority = (authority: string): ParsedTarget | null =>
  /^(?:\[[^\]]+\]|[^:[\]/?#@\\]+):[1-9]\d{0,4}$/.test(authority.trim())
    ? parseTargetUrl(`https://${authority.trim()}`)
    : null;

export function hostMatchesPattern(hostname: string, rawPattern: string): boolean {
  const pattern = rawPattern.trim().toLowerCase();
  if (!pattern || !hostname) return false;
  if (!pattern.startsWith("*.")) return pattern === "*" || hostname === pattern;
  return `.${hostname}`.endsWith(pattern.slice(1));
}

export interface EgressDecision {
  readonly allowed: boolean;
  readonly reason?: string;
  /** The policy names this very origin as loopback, so it may only be loopback. */
  readonly isLoopback?: boolean;
}

/** What the policy says about a destination as written. A CONNECT does not say its protocol. */
export function evaluateTargetPolicy(
  target: ParsedTarget,
  policy: EgressPolicy,
  isConnect: boolean,
): EgressDecision {
  const isTarget = (entry: string) => {
    const origin = parseTargetUrl(entry);
    if (!isConnect) return origin?.origin === target.origin;
    return origin?.hostname === target.hostname && origin.port === target.port;
  };
  const { allowedOrigins = [], allowedHosts = [], allowLoopbackOrigins = [] } = policy;
  if (allowLoopbackOrigins.some(isTarget)) return { allowed: true, isLoopback: true };
  if (!policy.allowPrivateIps && ipBytes(target.hostname) && isPrivateOrReservedIp(target.hostname))
    return { allowed: false, reason: "ssrf_private_ip_blocked" };
  const isListed =
    policy.allowPublicInternet ||
    allowedOrigins.some((entry) => entry.trim() === "*" || isTarget(entry)) ||
    allowedHosts.some((pattern) => hostMatchesPattern(target.hostname, pattern));
  return isListed ? { allowed: true } : { allowed: false, reason: "origin_not_allowed" };
}

/**
 * Whether going from one address to another leaves the site. From its http address to its own https one does not,
 * though the origin changes. That address still has to be allowed.
 */
export function leavesSite(from: ParsedTarget, to: ParsedTarget): boolean {
  const isOwnHttps = from.origin === `http://${from.hostname}` && to.origin === `https://${from.hostname}`;
  return from.origin !== to.origin && !isOwnHttps;
}

export type CheckedAddress = { readonly allowed: true; readonly ip: string; readonly family: 4 | 6 };

/** The name is not there, or whoever should know did not answer. */
const whyUnknown = ({ code }: NodeJS.ErrnoException) =>
  /NOTFOUND|NODATA|NONAME/.test(`${code}`) ? "dns_resolution_failed" : "dns_unavailable";

const LOOK_AGAIN_MS = 300;
/** Asked a second time before anybody is told that a name leads nowhere: a busy machine's DNS says so of good ones. */
async function lookUp(hostname: string): Promise<LookupAddress[]> {
  const ask = () => dns.lookup(hostname, { all: true, verbatim: true });
  return ask().catch(() => delay(LOOK_AGAIN_MS).then(ask));
}

/** Looks the destination up and checks every address it has; the one returned is the one to dial. */
export async function resolveAndValidateTarget(
  target: ParsedTarget,
  policy: EgressPolicy,
  isConnect: boolean,
): Promise<CheckedAddress | { readonly allowed: false; readonly reason: string }> {
  const refuse = (reason: string) => ({ allowed: false as const, reason });
  const { allowed, reason, isLoopback } = evaluateTargetPolicy(target, policy, isConnect);
  if (!allowed) return refuse(reason ?? "origin_not_allowed");
  const literal = ipBytes(target.hostname);
  const addresses = literal
    ? [{ address: target.hostname, family: literal.length === 4 ? 4 : 6 }]
    : await lookUp(target.hostname).catch(whyUnknown);
  if (typeof addresses === "string") return refuse(addresses);
  const [first] = addresses;
  if (!first) return refuse("dns_resolution_failed");
  for (const { address } of addresses) {
    if (isLoopback && !isLoopbackIp(address)) return refuse("ssrf_non_loopback_resolved");
    if (!isLoopback && !policy.allowPrivateIps && isPrivateOrReservedIp(address))
      return refuse("ssrf_private_ip_blocked");
  }
  return { allowed: true, ip: first.address, family: first.family === 6 ? 6 : 4 };
}
