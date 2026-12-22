// SPDX-License-Identifier: Apache-2.0
// `@belljar/contracts/proxy`: SOCKS5/HTTP proxy config, per-domain routing, mid-session rotation, CA bundles, and `/v1/fetch`.
import { createHash, X509Certificate } from "node:crypto";
import type {
  EgressMeteringStats,
  EgressTier,
  ProxyRouteRule,
  UpstreamProxyConfig,
} from "./egress-policy.ts";
import { originList } from "./lease-decoder.ts";
import {
  bool,
  type Check,
  type DecodeResult,
  decode,
  either,
  int,
  isPlainObject,
  list,
  map,
  num,
  object,
  oneOf,
  refuse,
  text,
} from "./shape.ts";

export type { ProxyRouteRule, UpstreamProxyConfig } from "./egress-policy.ts";

export const PROXY_ROUTE_MAX_RULES = 64;
const MAX_CA_BUNDLE_BYTES = 1024 * 1024;
const MAX_CA_CERTS = 64;

export interface RotateProxyRequest {
  /** The next exit, or `null` for direct egress. */
  readonly proxy: UpstreamProxyConfig | null;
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

const PROXY_PROTOCOLS = ["http:", "https:", "socks5:", "socks5h:"];

const proxyUrl: Check<string> = map(text(2048), (raw) => {
  const url = URL.parse(raw);
  if (!url?.hostname || !PROXY_PROTOCOLS.includes(url.protocol)) return undefined;
  if (url.port === "0") refuse("invalid_proxy_port");
  try {
    const [user = "", password = ""] = [url.username, url.password].map(decodeURIComponent);
    const isSocks = url.protocol.startsWith("socks");
    const fits = Buffer.byteLength(user) <= 255 && Buffer.byteLength(password) <= 255 && (user || !password);
    if (isSocks && !fits) refuse("invalid_proxy_credentials");
  } catch {
    refuse("invalid_proxy_credentials");
  }
  return raw;
});

const proxyFields = {
  url: proxyUrl,
  tier: oneOf("direct", "isp", "residential"),
  costUsdPerGb: num(0, Number.MAX_VALUE),
  label: text(128),
  geo: text(128),
  timeZone: text(128),
  locale: text(128),
  probeGeo: bool,
  probeTimeoutMs: int(100, 10_000),
  allowUpstreamHostnameResolution: bool,
};
const never = () => undefined;
const withTier = (proxy: UpstreamProxyConfig): UpstreamProxyConfig => ({
  ...proxy,
  tier: proxy.tier ?? "isp",
});
/** A fallback or routed proxy; it cannot nest further ones. */
const innerProxy = map(
  object<UpstreamProxyConfig>(
    { ...proxyFields, fallbackProxies: never, routes: never },
    { name: "proxy", required: ["url"] },
  ),
  withTier,
);
const route = object<ProxyRouteRule>(
  {
    domainPattern: map(text(253), (pattern) => normalizeProxyDomainPattern(pattern) ?? undefined),
    proxy: either(oneOf("direct"), innerProxy),
  },
  { name: "route", required: ["domainPattern", "proxy"] },
);
const upstreamProxy = map(
  object<UpstreamProxyConfig>(
    { ...proxyFields, fallbackProxies: list(innerProxy, 8), routes: list(route, PROXY_ROUTE_MAX_RULES) },
    { name: "proxy", required: ["url"] },
  ),
  withTier,
);
const rotation = object<RotateProxyRequest>(
  { proxy: (raw) => (raw === null ? null : upstreamProxy(raw)), closeActiveConnections: bool },
  { required: ["proxy"] },
);

const httpUrl = map(text(8192), (raw) =>
  /^https?:$/.test(URL.parse(raw)?.protocol ?? "") ? raw : undefined,
);
const headerName = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,128}$/;
const headers: Check<Record<string, string>> = (raw) => {
  if (!isPlainObject(raw)) return undefined;
  const entries = Object.entries(raw);
  if (entries.length > 32) refuse("too_many_headers");
  const value = text(4096, /^[\t\x20-\x7e\x80-\xff]*$/, 0);
  const valid = entries.every(([key, entry]) => headerName.test(key) && value(entry) !== undefined);
  return valid ? (raw as Record<string, string>) : undefined;
};
const remoteFetch = object<RemoteFetchRequest>(
  {
    url: httpUrl,
    method: map(text(16), (raw) =>
      oneOf("GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS")(raw.toUpperCase()),
    ),
    headers,
    body: text(512 * 1024, undefined, 0),
    format: oneOf("markdown", "text", "html", "json"),
    allowedOrigins: originList,
    allowLoopbackOrigins: originList,
    allowPublicInternet: bool,
    blockedHosts: originList,
    blockedPatterns: originList,
    categories: list(oneOf("trackers", "social", "file_shares"), 3),
    readOnly: bool,
    profileId: text(128, /^(?!\.{1,2}$)[A-Za-z0-9._-]+$/),
    maxBytes: int(1, 10 * 1024 * 1024),
    maxRedirects: int(0, 5),
    timeoutMs: int(1, 120_000),
  },
  { required: ["url"] },
);

export const decodeUpstreamProxyConfig = (raw: unknown): DecodeResult<UpstreamProxyConfig> =>
  decode(upstreamProxy, raw, "invalid_proxy");
/** `POST /v1/leases/:id/proxy`. */
export const decodeRotateProxyRequest = (raw: unknown): DecodeResult<RotateProxyRequest> =>
  decode(rotation, raw);
/** `POST /v1/fetch`. */
export const decodeRemoteFetchRequest = (raw: unknown): DecodeResult<RemoteFetchRequest> =>
  decode(remoteFetch, raw);

/** Validates and extracts individual PEM certificate blocks from a custom corporate CA bundle. */
export function parsePemCertificates(input: string | readonly string[]): string[] {
  const joined = typeof input === "string" ? input : input.join("\n");
  if (Buffer.byteLength(joined, "utf8") > MAX_CA_BUNDLE_BYTES) {
    throw new RangeError(`CA bundle exceeds maximum size of ${MAX_CA_BUNDLE_BYTES} bytes`);
  }
  const matches = joined.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? [];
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
