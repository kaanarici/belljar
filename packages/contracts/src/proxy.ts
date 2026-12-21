// SPDX-License-Identifier: Apache-2.0
// `@belljar/contracts/proxy`: SOCKS5/HTTP proxy config, per-domain routing, mid-session rotation, CA bundles, and `/v1/fetch`.
import { createHash, X509Certificate } from "node:crypto";
import type {
  EgressMeteringStats,
  EgressTier,
  ProxyRouteRule,
  UpstreamProxyConfig,
} from "./egress-policy.ts";
import {
  checkAllowedKeys,
  type DecodeResult,
  fail,
  isIntIn,
  isNonEmptyStr,
  isPlainObject,
  isStringArray,
} from "./http-types.ts";

export type { ProxyRouteRule, UpstreamProxyConfig } from "./egress-policy.ts";

export const PROXY_ROUTE_MAX_RULES = 64;
export const PROXY_FALLBACK_MAX = 8;
export const MAX_CA_BUNDLE_BYTES = 1024 * 1024;
export const MAX_CA_CERTS = 64;
export const SUPPORTED_PROXY_PROTOCOLS = new Set(["http:", "https:", "socks5:", "socks5h:"]);

const VALID_TIERS = new Set<string>(["direct", "isp", "residential"]);
const VALID_FETCH_METHODS = new Set<string>(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);
const VALID_FETCH_FORMATS = new Set<string>(["markdown", "text", "html", "json"]);

function isValidHeaderValue(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code === 0x09) continue;
    if (code < 0x20 || code === 0x7f || code > 0xff) return false;
  }
  return true;
}

function validateProxyUrlParts(parsed: URL): string | null {
  if (parsed.port) {
    const port = Number.parseInt(parsed.port, 10);
    if (!Number.isInteger(port) || port <= 0 || port > 65_535) return "invalid_proxy_port";
  }
  if (parsed.username || parsed.password) {
    let user: string;
    let pass: string;
    try {
      user = decodeURIComponent(parsed.username);
      pass = decodeURIComponent(parsed.password);
    } catch {
      return "invalid_proxy_credentials";
    }
    if (parsed.protocol === "socks5:" || parsed.protocol === "socks5h:") {
      if (!user || Buffer.byteLength(user, "utf8") > 255 || Buffer.byteLength(pass, "utf8") > 255) {
        return "invalid_proxy_credentials";
      }
    }
  }
  return null;
}
const VALID_BLOCK_CATEGORIES = new Set<string>(["trackers", "social", "file_shares"]);
const PROFILE_ID_RE = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,128}$/;
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,128}$/;
const POLLUTING_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const PEM_CERT_RE = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g;

const PROXY_KEYS = new Set([
  "url",
  "tier",
  "costUsdPerGb",
  "label",
  "geo",
  "timeZone",
  "locale",
  "probeGeo",
  "probeTimeoutMs",
  "allowUpstreamHostnameResolution",
  "fallbackProxies",
  "routes",
]);
const ROUTE_KEYS = new Set(["domainPattern", "proxy"]);
const ROTATE_KEYS = new Set(["proxy", "poolNext", "domain", "closeActiveConnections"]);
const FETCH_KEYS = new Set([
  "url",
  "method",
  "headers",
  "body",
  "format",
  "allowedOrigins",
  "allowLoopbackOrigins",
  "allowPublicInternet",
  "blockedHosts",
  "blockedPatterns",
  "categories",
  "readOnly",
  "profileId",
  "maxBytes",
  "maxRedirects",
  "timeoutMs",
]);

export interface RotateProxyRequest {
  /** Explicit new proxy config, or `null` to reset to direct egress. Mutually exclusive with `poolNext`. */
  readonly proxy?: UpstreamProxyConfig | null;
  /** Rotate to the next healthy exit from the daemon's configured `UpstreamProxyPool`. */
  readonly poolNext?: boolean;
  /** Optional target domain hint for pool exit selection (skips exits cooled down for this domain). */
  readonly domain?: string;
  /** Tear down active idle/in-flight upstream sockets so the next request exits via the new IP (default true). */
  readonly closeActiveConnections?: boolean;
}

export interface RotateProxyReply {
  readonly ok: true;
  readonly tier: EgressTier;
  readonly egressLabel: string;
  readonly hasUpstreamProxy: boolean;
  readonly rotationCount: number;
}

export type RemoteFetchFormat = "markdown" | "text" | "html" | "json";

export interface RemoteFetchRequest {
  readonly url: string;
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly format?: RemoteFetchFormat;
  readonly allowedOrigins?: readonly string[];
  readonly allowLoopbackOrigins?: readonly string[];
  readonly allowPublicInternet?: boolean;
  readonly blockedHosts?: readonly string[];
  readonly blockedPatterns?: readonly string[];
  readonly categories?: readonly ("trackers" | "social" | "file_shares")[];
  readonly readOnly?: boolean;
  readonly profileId?: string;
  readonly maxBytes?: number;
  readonly maxRedirects?: number;
  readonly timeoutMs?: number;
}

export interface RemoteFetchReply {
  readonly url: string;
  readonly finalUrl: string;
  readonly status: number;
  readonly contentType: string;
  readonly format: RemoteFetchFormat;
  readonly content: string;
  readonly title?: string;
  readonly json?: unknown;
  readonly bytes: number;
  readonly truncated: boolean;
  readonly durationMs: number;
  readonly redirectCount: number;
  readonly policyName?: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly egressMeteringStats?: EgressMeteringStats;
}

/** Normalizes a proxy routing domain pattern: exact hostname, `*.example.com`, or `*`. */
export function normalizeProxyDomainPattern(raw: string): string | null {
  const trimmed = raw.trim().toLowerCase().replace(/\.+$/, "");
  if (!trimmed || trimmed.length > 253 || /[\s/?#@\\:]/.test(trimmed)) return null;
  if (trimmed === "*") return "*";
  if (trimmed.startsWith("*.")) {
    const suffix = trimmed.slice(2);
    if (!suffix || suffix.includes("*") || suffix.includes("..") || suffix.startsWith(".")) return null;
    return `*.${suffix}`;
  }
  if (trimmed.includes("*") || trimmed.includes("..") || trimmed.startsWith(".")) return null;
  return trimmed;
}

/** Strict decoder for `UpstreamProxyConfig` (HTTP, HTTPS, SOCKS5, SOCKS5h, fallbacks, and domain routes). */
export function decodeUpstreamProxyConfig(
  raw: unknown,
  allowNested = true,
): DecodeResult<UpstreamProxyConfig> {
  if (!isPlainObject(raw)) return fail("invalid_proxy");
  if (Object.keys(raw).some((k) => POLLUTING_KEYS.has(k))) return fail("forbidden_key");
  const unknown = checkAllowedKeys(raw, PROXY_KEYS);
  if (unknown) return fail(`proxy.${unknown}`);
  if (!isNonEmptyStr(raw.url, 2048)) return fail("invalid_proxy_url");
  const parsed = URL.parse(raw.url);
  if (!parsed || !SUPPORTED_PROXY_PROTOCOLS.has(parsed.protocol) || !parsed.hostname) {
    return fail("invalid_proxy_url");
  }
  const urlErr = validateProxyUrlParts(parsed);
  if (urlErr) return fail(urlErr);
  const tier = raw.tier ?? "isp";
  if (typeof tier !== "string" || !VALID_TIERS.has(tier)) return fail("invalid_proxy_tier");
  const out: UpstreamProxyConfig = { url: raw.url, tier: tier as EgressTier };
  if (raw.costUsdPerGb !== undefined) {
    if (typeof raw.costUsdPerGb !== "number" || !Number.isFinite(raw.costUsdPerGb) || raw.costUsdPerGb < 0) {
      return fail("invalid_proxy_costUsdPerGb");
    }
    out.costUsdPerGb = raw.costUsdPerGb;
  }
  for (const field of ["label", "geo", "timeZone", "locale"] as const) {
    const val = raw[field];
    if (val !== undefined) {
      if (!isNonEmptyStr(val, 128)) return fail(`invalid_proxy_${field}`);
      out[field] = val;
    }
  }
  for (const flag of ["probeGeo", "allowUpstreamHostnameResolution"] as const) {
    if (raw[flag] !== undefined) {
      if (typeof raw[flag] !== "boolean") return fail(`invalid_proxy_${flag}`);
      out[flag] = raw[flag];
    }
  }
  if (raw.probeTimeoutMs !== undefined) {
    if (!isIntIn(raw.probeTimeoutMs, 100, 10_000)) return fail("invalid_proxy_probeTimeoutMs");
    out.probeTimeoutMs = raw.probeTimeoutMs;
  }
  if (raw.fallbackProxies !== undefined) {
    if (
      !allowNested ||
      !Array.isArray(raw.fallbackProxies) ||
      raw.fallbackProxies.length > PROXY_FALLBACK_MAX
    )
      return fail("invalid_proxy_fallbackProxies");
    const fallbacks: UpstreamProxyConfig[] = [];
    for (const item of raw.fallbackProxies) {
      const dec = decodeUpstreamProxyConfig(item, false);
      if (!dec.ok) return dec;
      fallbacks.push(dec.value);
    }
    out.fallbackProxies = fallbacks;
  }
  if (raw.routes !== undefined) {
    if (!allowNested || !Array.isArray(raw.routes) || raw.routes.length > PROXY_ROUTE_MAX_RULES) {
      return fail("invalid_proxy_routes");
    }
    const routes: ProxyRouteRule[] = [];
    for (const rule of raw.routes) {
      if (!isPlainObject(rule) || Object.keys(rule).some((k) => POLLUTING_KEYS.has(k))) {
        return fail("invalid_proxy_route");
      }
      const badKey = checkAllowedKeys(rule, ROUTE_KEYS);
      if (badKey) return fail(`route.${badKey}`);
      if (typeof rule.domainPattern !== "string") return fail("invalid_proxy_route_domain");
      const pattern = normalizeProxyDomainPattern(rule.domainPattern);
      if (!pattern) return fail("invalid_proxy_route_domain");
      if (rule.proxy === "direct") {
        routes.push({ domainPattern: pattern, proxy: "direct" });
      } else {
        const dec = decodeUpstreamProxyConfig(rule.proxy, false);
        if (!dec.ok) return dec;
        routes.push({ domainPattern: pattern, proxy: dec.value });
      }
    }
    out.routes = routes;
  }
  return { ok: true, value: out };
}

/** Strict decoder for `POST /v1/leases/:id/proxy`. */
export function decodeRotateProxyRequest(raw: unknown): DecodeResult<RotateProxyRequest> {
  if (!isPlainObject(raw)) return fail("body_must_be_object");
  if (Object.keys(raw).some((k) => POLLUTING_KEYS.has(k))) return fail("forbidden_key");
  const unknown = checkAllowedKeys(raw, ROTATE_KEYS);
  if (unknown) return fail(unknown);
  const hasProxy = "proxy" in raw && raw.proxy !== undefined;
  const poolNext = raw.poolNext === true;
  if (raw.poolNext !== undefined && typeof raw.poolNext !== "boolean") return fail("invalid_poolNext");
  if (hasProxy && poolNext) return fail("proxy_and_poolNext_mutually_exclusive");
  if (!hasProxy && !poolNext) return fail("proxy_or_poolNext_required");
  let proxy: UpstreamProxyConfig | null | undefined;
  if (hasProxy) {
    if (raw.proxy === null) proxy = null;
    else {
      const dec = decodeUpstreamProxyConfig(raw.proxy, true);
      if (!dec.ok) return dec;
      proxy = dec.value;
    }
  }
  if (raw.domain !== undefined && !isNonEmptyStr(raw.domain, 253)) return fail("invalid_domain");
  if (raw.closeActiveConnections !== undefined && typeof raw.closeActiveConnections !== "boolean") {
    return fail("invalid_closeActiveConnections");
  }
  return {
    ok: true,
    value: {
      ...(hasProxy ? { proxy } : {}),
      ...(poolNext ? { poolNext: true } : {}),
      ...(typeof raw.domain === "string" ? { domain: raw.domain } : {}),
      ...(typeof raw.closeActiveConnections === "boolean"
        ? { closeActiveConnections: raw.closeActiveConnections }
        : {}),
    },
  };
}

/** Strict decoder for `POST /v1/fetch`. */
export function decodeRemoteFetchRequest(raw: unknown): DecodeResult<RemoteFetchRequest> {
  if (!isPlainObject(raw)) return fail("body_must_be_object");
  if (Object.keys(raw).some((k) => POLLUTING_KEYS.has(k))) return fail("forbidden_key");
  const unknown = checkAllowedKeys(raw, FETCH_KEYS);
  if (unknown) return fail(unknown);
  if (!isNonEmptyStr(raw.url, 8192)) return fail("invalid_url");
  const parsed = URL.parse(raw.url);
  if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) {
    return fail("invalid_url");
  }
  if (
    raw.method !== undefined &&
    (typeof raw.method !== "string" || !VALID_FETCH_METHODS.has(raw.method.toUpperCase()))
  ) {
    return fail("invalid_method");
  }
  if (raw.format !== undefined && (typeof raw.format !== "string" || !VALID_FETCH_FORMATS.has(raw.format))) {
    return fail("invalid_format");
  }
  if (raw.body !== undefined && (typeof raw.body !== "string" || raw.body.length > 512 * 1024)) {
    return fail("invalid_body");
  }
  let headers: Record<string, string> | undefined;
  if (raw.headers !== undefined) {
    if (!isPlainObject(raw.headers) || Object.keys(raw.headers).some((k) => POLLUTING_KEYS.has(k))) {
      return fail("invalid_headers");
    }
    const entries = Object.entries(raw.headers);
    if (entries.length > 32) return fail("too_many_headers");
    headers = {};
    for (const [k, v] of entries) {
      if (!HEADER_NAME_RE.test(k) || typeof v !== "string" || v.length > 4096 || !isValidHeaderValue(v)) {
        return fail("invalid_headers");
      }
      headers[k] = v;
    }
  }
  for (const listKey of [
    "allowedOrigins",
    "allowLoopbackOrigins",
    "blockedHosts",
    "blockedPatterns",
  ] as const) {
    if (raw[listKey] !== undefined && !isStringArray(raw[listKey])) return fail(`invalid_${listKey}`);
  }
  if (raw.categories !== undefined) {
    if (
      !Array.isArray(raw.categories) ||
      !raw.categories.every((c) => typeof c === "string" && VALID_BLOCK_CATEGORIES.has(c))
    ) {
      return fail("invalid_categories");
    }
  }
  if (raw.allowPublicInternet !== undefined && typeof raw.allowPublicInternet !== "boolean") {
    return fail("invalid_allowPublicInternet");
  }
  if (raw.readOnly !== undefined && typeof raw.readOnly !== "boolean") return fail("invalid_readOnly");
  if (
    raw.profileId !== undefined &&
    (typeof raw.profileId !== "string" || !PROFILE_ID_RE.test(raw.profileId))
  ) {
    return fail("invalid_profileId");
  }
  if (raw.maxBytes !== undefined && !isIntIn(raw.maxBytes, 1, 10 * 1024 * 1024))
    return fail("invalid_maxBytes");
  if (raw.maxRedirects !== undefined && !isIntIn(raw.maxRedirects, 0, 5)) return fail("invalid_maxRedirects");
  if (raw.timeoutMs !== undefined && !isIntIn(raw.timeoutMs, 1, 120_000)) return fail("invalid_timeoutMs");

  return {
    ok: true,
    value: {
      url: raw.url,
      ...(typeof raw.method === "string" ? { method: raw.method.toUpperCase() } : {}),
      ...(headers ? { headers } : {}),
      ...(typeof raw.body === "string" ? { body: raw.body } : {}),
      ...(typeof raw.format === "string" ? { format: raw.format as RemoteFetchFormat } : {}),
      ...(Array.isArray(raw.allowedOrigins) ? { allowedOrigins: [...raw.allowedOrigins] } : {}),
      ...(Array.isArray(raw.allowLoopbackOrigins)
        ? { allowLoopbackOrigins: [...raw.allowLoopbackOrigins] }
        : {}),
      ...(typeof raw.allowPublicInternet === "boolean"
        ? { allowPublicInternet: raw.allowPublicInternet }
        : {}),
      ...(Array.isArray(raw.blockedHosts) ? { blockedHosts: [...raw.blockedHosts] } : {}),
      ...(Array.isArray(raw.blockedPatterns) ? { blockedPatterns: [...raw.blockedPatterns] } : {}),
      ...(Array.isArray(raw.categories)
        ? { categories: [...(raw.categories as ("trackers" | "social" | "file_shares")[])] }
        : {}),
      ...(typeof raw.readOnly === "boolean" ? { readOnly: raw.readOnly } : {}),
      ...(typeof raw.profileId === "string" ? { profileId: raw.profileId } : {}),
      ...(typeof raw.maxBytes === "number" ? { maxBytes: raw.maxBytes } : {}),
      ...(typeof raw.maxRedirects === "number" ? { maxRedirects: raw.maxRedirects } : {}),
      ...(typeof raw.timeoutMs === "number" ? { timeoutMs: raw.timeoutMs } : {}),
    },
  };
}

/** Validates and extracts individual PEM certificate blocks from a custom corporate CA bundle. */
export function parsePemCertificates(input: string | readonly string[]): string[] {
  const joined = typeof input === "string" ? input : input.join("\n");
  if (Buffer.byteLength(joined, "utf8") > MAX_CA_BUNDLE_BYTES) {
    throw new RangeError(`CA bundle exceeds maximum size of ${MAX_CA_BUNDLE_BYTES} bytes`);
  }
  const matches = joined.match(PEM_CERT_RE) ?? [];
  if (matches.length === 0) {
    throw new TypeError("CA bundle contains no valid PEM CERTIFICATE blocks");
  }
  if (matches.length > MAX_CA_CERTS) {
    throw new RangeError(`CA bundle exceeds maximum of ${MAX_CA_CERTS} certificates`);
  }
  const validated: string[] = [];
  for (const pem of matches) {
    // Throws on malformed ASN.1/X.509 encoding so corrupt certs fail closed at load time.
    new X509Certificate(pem);
    validated.push(pem.trim());
  }
  return validated;
}

/** Computes sorted, deduplicated Chrome SPKI SHA-256 base64 pins for every certificate in a PEM bundle. */
export function extractSpkiPinsFromPem(input: string | readonly string[]): string[] {
  const certs = parsePemCertificates(input);
  const pins = new Set<string>();
  for (const pem of certs) {
    const cert = new X509Certificate(pem);
    const spkiDer = cert.publicKey.export({ type: "spki", format: "der" });
    pins.add(createHash("sha256").update(spkiDer).digest("base64"));
  }
  return [...pins].sort();
}
