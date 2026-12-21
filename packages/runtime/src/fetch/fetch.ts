// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import tls from "node:tls";
import type {
  EgressMeteringStats,
  EgressPolicy,
  SessionCookieState,
  UpstreamProxyConfig,
} from "@belljar/contracts";
import { parsePemCertificates } from "@belljar/contracts/proxy";
import { HostEgressBroker, isLoopbackIp, isPrivateOrReservedIp, redactUrl } from "@belljar/engine";
import { parseIpv6Bytes } from "@belljar/engine/internal";
import type { EncryptedProfileStore } from "../profiles.ts";
import { brokerHttpRequest } from "./broker-transport.ts";
import {
  canonicalOrigin,
  evaluateNavigationPolicy,
  type NavigationPolicy,
  type NavigationPolicyRegistry,
  normalizeHostname,
  type ResolvedNavigationPolicy,
  resolveNavigationPolicy,
} from "./policies.ts";
import {
  decodeAndFormatBody,
  type FetchOutputFormat,
  FetchPolicyError,
  type FetchPolicyErrorCode,
  parseSetCookieHeaders,
  pinnedHttpRequest,
  redactResponseHeaders,
  selectCookiesForRequest,
} from "./transport.ts";

export const DEFAULT_FETCH_MAX_BYTES = 2 * 1024 * 1024;
export const MAX_FETCH_MAX_BYTES = 10 * 1024 * 1024;
export const DEFAULT_FETCH_MAX_REDIRECTS = 5;
export const DEFAULT_FETCH_TIMEOUT_MS = 15_000;
export const DEFAULT_FETCH_USER_AGENT = "BelljarFetch/1.0 (+https://github.com/kaanarici/belljar)";

export type FetchDnsLookup = (
  hostname: string,
  options: { all: true; verbatim: true },
) => Promise<ReadonlyArray<{ address: string; family: number }>>;

export interface FetchProfileAuth {
  readonly store: EncryptedProfileStore;
  readonly profileId: string;
  readonly principalId?: string;
  readonly nowMs?: number;
}

export interface FetchPageOptions extends Partial<Omit<NavigationPolicy, "name">> {
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string | Uint8Array;
  readonly format?: FetchOutputFormat;
  readonly policy?: string | NavigationPolicy;
  readonly policyRegistry?: NavigationPolicyRegistry;
  readonly profile?: FetchProfileAuth;
  readonly upstreamProxy?: UpstreamProxyConfig;
  readonly fallbackUpstreamProxies?: readonly UpstreamProxyConfig[];
  readonly broker?: HostEgressBroker;
  readonly useEgressBroker?: boolean;
  readonly caBundlePem?: string | readonly string[];
  readonly maxBytes?: number;
  readonly maxRedirects?: number;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly lookup?: FetchDnsLookup;
}

export interface FetchPageResult {
  readonly url: string;
  readonly finalUrl: string;
  readonly status: number;
  readonly contentType: string;
  readonly format: FetchOutputFormat;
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

const VALID_FORMATS = new Set<string>(["markdown", "text", "html", "json"]);
/** The only caller headers that follow a redirect to another origin; any other may carry a credential. */
const CROSS_ORIGIN_SAFE = new Set(["accept", "accept-language", "accept-encoding", "user-agent"]);
const BODY_HEADERS = new Set(["content-type", "content-length"]);

const firstHdr = (v: string | string[] | undefined): string => (Array.isArray(v) ? (v[0] ?? "") : (v ?? ""));
const dropHdrs = (h: Record<string, string>, fn: (lower: string) => boolean): void => {
  for (const k of Object.keys(h)) if (fn(k.toLowerCase())) delete h[k];
};
const boundInt = (val: number | undefined, def: number, min: number, max: number, label: string): number => {
  const n = val ?? def;
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new FetchPolicyError("fetch_failed", `${label} must be an integer in [${min}, ${max}]`);
  }
  return n;
};

function resolveEffectivePolicy(o: FetchPageOptions): { policy: ResolvedNavigationPolicy; named?: string } {
  try {
    if (typeof o.policy === "string") {
      if (!o.policyRegistry) {
        throw new FetchPolicyError("policy_blocked", `No policyRegistry provided to resolve "${o.policy}"`);
      }
      return { policy: o.policyRegistry.resolve(o.policy, o), named: o.policy.trim() };
    }
    if (o.policy) {
      const policy = resolveNavigationPolicy(o.policy, o);
      return { policy, named: policy.name };
    }
    return { policy: resolveNavigationPolicy({ name: "inline", ...o }) };
  } catch (e) {
    if (e instanceof FetchPolicyError) throw e;
    throw new FetchPolicyError("policy_blocked", e instanceof Error ? e.message : String(e));
  }
}

async function validateAndPinHop(
  rawUrl: string,
  policy: ResolvedNavigationPolicy,
  isRedirect: boolean,
  lookupFn: FetchDnsLookup,
): Promise<{ url: URL; pin: { ip: string; family: 4 | 6 } }> {
  const safeUrl = redactUrl(rawUrl);
  const parsed = URL.parse(rawUrl);
  const code = (base: FetchPolicyErrorCode): FetchPolicyErrorCode => (isRedirect ? "redirect_blocked" : base);
  if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) {
    throw new FetchPolicyError(code("invalid_url"), `Invalid or unsupported URL: ${safeUrl}`, {
      url: safeUrl,
      detail: "invalid_url",
    });
  }
  if (parsed.username || parsed.password) {
    throw new FetchPolicyError(code("invalid_url"), `Embedded credentials are not allowed: ${safeUrl}`, {
      url: safeUrl,
      detail: "embedded_credentials_not_allowed",
    });
  }
  const decision = evaluateNavigationPolicy(parsed, policy);
  if (!decision.allowed) {
    const r = decision.reason;
    const base: FetchPolicyErrorCode =
      r === "ssrf_blocked"
        ? "ssrf_blocked"
        : r === "origin_not_allowed"
          ? "origin_not_allowed"
          : r === "invalid_url" || r === "embedded_credentials_not_allowed"
            ? "invalid_url"
            : "policy_blocked";
    throw new FetchPolicyError(code(base), `Blocked ${safeUrl} (${r})`, {
      url: safeUrl,
      detail: r,
      ...(decision.matchedRule ? { matchedRule: decision.matchedRule } : {}),
    });
  }
  const host = normalizeHostname(parsed.hostname);
  const loopbackOk = policy.allowLoopbackOrigins.includes(canonicalOrigin(parsed));
  const ipKind = isIP(host);
  let addrs: ReadonlyArray<{ address: string; family: number }>;
  if (ipKind !== 0) addrs = [{ address: host, family: ipKind }];
  else if (parseIpv6Bytes(host) !== null) addrs = [{ address: host, family: 6 }];
  else {
    try {
      addrs = await lookupFn(host, { all: true, verbatim: true });
    } catch (e) {
      throw new FetchPolicyError("fetch_failed", `DNS resolution failed for ${host}`, {
        url: safeUrl,
        retryable: true,
        cause: e,
      });
    }
  }
  if (addrs.length === 0) {
    throw new FetchPolicyError("fetch_failed", `DNS returned no addresses for ${host}`, { url: safeUrl });
  }
  for (const a of addrs) {
    if (loopbackOk ? !isLoopbackIp(a.address) : isPrivateOrReservedIp(a.address)) {
      throw new FetchPolicyError(code("ssrf_blocked"), `SSRF blocked resolved IP for ${safeUrl}`, {
        url: safeUrl,
        detail: loopbackOk ? "ssrf_non_loopback_resolved" : "ssrf_private_ip_resolved",
      });
    }
  }
  const chosen = addrs[0] ?? { address: host, family: 4 };
  return { url: parsed, pin: { ip: chosen.address, family: chosen.family === 6 ? 6 : 4 } };
}

function estimateRequestHeadBytes(
  headers: Readonly<Record<string, string>>,
  cookies: readonly SessionCookieState[] | undefined,
): number {
  let bytes = 0;
  for (const [k, v] of Object.entries(headers)) bytes += Buffer.byteLength(k) + Buffer.byteLength(v) + 4;
  if (cookies) {
    for (const c of cookies) bytes += Buffer.byteLength(c.name) + Buffer.byteLength(c.value) + 4;
  }
  return bytes;
}

function toBrokerEgressPolicy(
  policy: ResolvedNavigationPolicy,
  maxBytes: number,
  maxRedirects: number,
  body: string | Uint8Array | undefined,
  requestHeadBytes: number,
): EgressPolicy {
  const allowPublicInternet = policy.allowedOrigins.includes("*");
  const allowedOrigins = policy.allowedOrigins.filter((origin) => origin !== "*");
  const bodyBytes = typeof body === "string" ? Buffer.byteLength(body) : (body?.byteLength ?? 0);
  // Broker meters wire bytes (TLS handshake, request/response headers, cookies, body, and redirects)
  // across the whole binding; include request header/cookie size + 64 KiB framing headroom per hop.
  const maxTotal = (maxRedirects + 1) * (maxBytes + bodyBytes + requestHeadBytes + 64 * 1024);
  return {
    ...(allowPublicInternet ? { allowPublicInternet: true } : { allowPublicInternet: false, allowedOrigins }),
    ...(policy.allowLoopbackOrigins.length > 0
      ? { allowLoopbackOrigins: [...policy.allowLoopbackOrigins] }
      : {}),
    ...(policy.readOnly ? { readOnly: true } : {}),
    followOffsiteRedirects: true,
    maxBytes: maxTotal,
  };
}

function parseCaBundle(caBundlePem: string | readonly string[] | undefined): string[] | undefined {
  if (caBundlePem === undefined) return undefined;
  let customCerts: string[];
  try {
    customCerts = parsePemCertificates(caBundlePem);
  } catch (e) {
    throw new FetchPolicyError(
      "fetch_failed",
      `Invalid caBundlePem: ${e instanceof Error ? e.message : String(e)}`,
      { detail: "invalid_ca_bundle", cause: e },
    );
  }
  return [...tls.rootCertificates, ...customCerts];
}

async function loadProfileAuth(profile: FetchProfileAuth | undefined) {
  if (!profile) return undefined;
  const principalId = profile.principalId ?? "local-user";
  const loaded = await profile.store.loadAsync({
    principalId,
    profileId: profile.profileId,
    ...(profile.nowMs !== undefined ? { nowMs: profile.nowMs } : {}),
  });
  if (!loaded) {
    throw new FetchPolicyError(
      "fetch_failed",
      `Profile "${profile.profileId}" not found for "${principalId}"`,
    );
  }
  const origins = new Set(
    loaded.metadata.allowedOrigins.flatMap((o) => {
      const u = URL.parse(o);
      return u ? [canonicalOrigin(u)] : [];
    }),
  );
  return { cookies: loaded.data.cookies, origins, nowMs: profile.nowMs };
}

const MAX_REDIRECT_COOKIES = 64;

function storeOriginCookies(
  jar: Map<string, SessionCookieState[]>,
  originKey: string,
  incoming: readonly SessionCookieState[],
): void {
  if (incoming.length === 0) return;
  const list = jar.get(originKey) ?? [];
  for (const c of incoming) {
    const idx = list.findIndex((e) => e.name === c.name && e.domain === c.domain && e.path === c.path);
    if (idx >= 0) list[idx] = c;
    else if (list.length < MAX_REDIRECT_COOKIES) list.push(c);
  }
  jar.set(originKey, list);
}

function mergeOriginCookies(
  base: readonly SessionCookieState[],
  jar: readonly SessionCookieState[],
): SessionCookieState[] {
  if (jar.length === 0) return [...base];
  const merged = [...base];
  for (const c of jar) {
    const idx = merged.findIndex((e) => e.name === c.name && e.domain === c.domain && e.path === c.path);
    if (idx >= 0) merged[idx] = c;
    else merged.push(c);
  }
  return merged;
}

function applyHopCookies(
  hopHeaders: Record<string, string>,
  hopUrl: URL,
  hopOrigin: string,
  profileAuth: Awaited<ReturnType<typeof loadProfileAuth>>,
  jarForOrigin: readonly SessionCookieState[],
  nowMs: number,
): void {
  if (profileAuth) {
    dropHdrs(hopHeaders, (k) => k === "cookie");
    const baseCookies = profileAuth.origins.has(hopOrigin) ? profileAuth.cookies : [];
    const cookieHeader = selectCookiesForRequest(
      mergeOriginCookies(baseCookies, jarForOrigin),
      hopUrl,
      nowMs,
    );
    if (cookieHeader) hopHeaders.cookie = cookieHeader;
    return;
  }
  if (jarForOrigin.length === 0) return;
  const jarHeader = selectCookiesForRequest(jarForOrigin, hopUrl, nowMs);
  if (!jarHeader) return;
  const existingKey = Object.keys(hopHeaders).find((k) => k.toLowerCase() === "cookie");
  const existing = existingKey ? hopHeaders[existingKey] : undefined;
  if (existingKey && existingKey !== "cookie") delete hopHeaders[existingKey];
  hopHeaders.cookie = existing ? `${existing}; ${jarHeader}` : jarHeader;
}

/** Policy-bound, SSRF-safe, no-browser page fetch with optional encrypted profile cookie injection. */
export async function fetchPage(rawUrl: string, options: FetchPageOptions = {}): Promise<FetchPageResult> {
  const started = performance.now();
  const format: FetchOutputFormat = options.format ?? "markdown";
  if (!VALID_FORMATS.has(format)) {
    throw new FetchPolicyError("fetch_failed", `Unsupported format: ${String(format)}`);
  }
  const maxBytes = boundInt(options.maxBytes, DEFAULT_FETCH_MAX_BYTES, 1, MAX_FETCH_MAX_BYTES, "maxBytes");
  const maxRedirects = boundInt(options.maxRedirects, DEFAULT_FETCH_MAX_REDIRECTS, 0, 5, "maxRedirects");
  const timeoutMs = boundInt(options.timeoutMs, DEFAULT_FETCH_TIMEOUT_MS, 1, 120_000, "timeoutMs");
  const { policy, named: policyName } = resolveEffectivePolicy(options);
  let method = (options.method ?? "GET").trim().toUpperCase();
  if (!/^[A-Z]+$/.test(method)) throw new FetchPolicyError("fetch_failed", `Invalid HTTP method: ${method}`);
  if (policy.readOnly && method !== "GET" && method !== "HEAD") {
    throw new FetchPolicyError("read_only_blocked", `Method ${method} is blocked by read-only policy`, {
      url: redactUrl(rawUrl),
    });
  }
  const ca = parseCaBundle(options.caBundlePem);
  if (options.broker && options.broker.port <= 0) {
    throw new FetchPolicyError("fetch_failed", "Provided HostEgressBroker is not listening");
  }
  const profileAuth = await loadProfileAuth(options.profile);
  const baseHeaders: Record<string, string> = { ...(options.headers ?? {}) };
  dropHdrs(baseHeaders, (k) => k === "host");
  if (!Object.keys(baseHeaders).some((k) => k.toLowerCase() === "accept-encoding")) {
    baseHeaders["accept-encoding"] = "identity";
  }
  if (!Object.keys(baseHeaders).some((k) => k.toLowerCase() === "user-agent")) {
    baseHeaders["user-agent"] = DEFAULT_FETCH_USER_AGENT;
  }
  const redirectCookies = new Map<string, SessionCookieState[]>();
  let body = options.body;
  let currentUrlStr = rawUrl;
  let redirectCount = 0;
  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  const lookupFn: FetchDnsLookup = options.lookup ?? ((h, opts) => dnsLookup(h, opts));

  let ownedBroker: HostEgressBroker | undefined;
  let brokerPort: number | undefined = options.broker?.port;
  try {
    if (!options.broker && (options.upstreamProxy || options.useEgressBroker)) {
      ownedBroker = await HostEgressBroker.start({
        ...(options.upstreamProxy ? { upstreamProxy: options.upstreamProxy } : {}),
        ...(options.fallbackUpstreamProxies
          ? { fallbackUpstreamProxies: options.fallbackUpstreamProxies }
          : {}),
        ...(ca ? { upstreamProxyCa: ca } : {}),
      });
      const headBytes = estimateRequestHeadBytes(baseHeaders, profileAuth?.cookies);
      const egressPolicy = toBrokerEgressPolicy(policy, maxBytes, maxRedirects, body, headBytes);
      ownedBroker.bind(`fetch-${randomUUID()}`, 1, egressPolicy);
      brokerPort = ownedBroker.port;
    }
    const meterBroker = options.broker ?? ownedBroker;

    for (let hop = 0; ; hop++) {
      const { url: hopUrl, pin } = await validateAndPinHop(currentUrlStr, policy, hop > 0, lookupFn);
      const hopOrigin = canonicalOrigin(hopUrl);
      const hopHeaders: Record<string, string> = { ...baseHeaders };
      const nowMs = profileAuth?.nowMs ?? Date.now();
      applyHopCookies(
        hopHeaders,
        hopUrl,
        hopOrigin,
        profileAuth,
        redirectCookies.get(hopOrigin) ?? [],
        nowMs,
      );
      const res =
        brokerPort !== undefined
          ? await brokerHttpRequest(brokerPort, hopUrl, method, hopHeaders, body, maxBytes, signal, ca)
          : await pinnedHttpRequest(hopUrl, pin, method, hopHeaders, body, maxBytes, signal, ca);
      const location = firstHdr(res.rawHeaders.location);
      if (res.status >= 300 && res.status < 400 && location) {
        if (hop >= maxRedirects) {
          throw new FetchPolicyError("redirect_blocked", `Exceeded maximum of ${maxRedirects} redirects`, {
            url: redactUrl(hopUrl.toString()),
            detail: "max_redirects_exceeded",
          });
        }
        const next = URL.parse(location, hopUrl);
        if (!next) {
          throw new FetchPolicyError("redirect_blocked", "Invalid redirect Location header", {
            url: redactUrl(hopUrl.toString()),
            detail: "invalid_redirect_location",
          });
        }
        storeOriginCookies(
          redirectCookies,
          hopOrigin,
          parseSetCookieHeaders(res.rawHeaders["set-cookie"], hopUrl, nowMs),
        );
        // Fetch spec: 303 turns any method but GET and HEAD into a bodiless GET; 301/302 only do so for POST.
        const seeOther = res.status === 303 && method !== "GET" && method !== "HEAD";
        if (seeOther || ((res.status === 301 || res.status === 302) && method === "POST")) {
          method = "GET";
          body = undefined;
          dropHdrs(baseHeaders, (k) => BODY_HEADERS.has(k));
        }
        if (canonicalOrigin(next) !== hopOrigin) {
          const kept = (k: string) => CROSS_ORIGIN_SAFE.has(k) || (body !== undefined && BODY_HEADERS.has(k));
          dropHdrs(baseHeaders, (k) => !kept(k));
        }
        currentUrlStr = next.toString();
        redirectCount += 1;
        continue;
      }
      const finalUrl = hopUrl.toString();
      const contentType = firstHdr(res.rawHeaders["content-type"]);
      const out = decodeAndFormatBody(
        res.body,
        firstHdr(res.rawHeaders["content-encoding"]),
        contentType,
        format,
        maxBytes,
        redactUrl(finalUrl),
        res.status,
      );
      const egressMeteringStats = meterBroker?.getMeteringStats();
      return {
        url: rawUrl,
        finalUrl,
        status: res.status,
        contentType,
        format,
        content: out.content,
        ...(out.title !== undefined ? { title: out.title } : {}),
        ...(out.json !== undefined ? { json: out.json } : {}),
        bytes: out.bytes,
        truncated: false,
        durationMs: Math.max(0, Math.round(performance.now() - started)),
        redirectCount,
        ...(policyName ? { policyName } : {}),
        headers: redactResponseHeaders(res.rawHeaders),
        ...(egressMeteringStats ? { egressMeteringStats } : {}),
      };
    }
  } finally {
    if (ownedBroker) await ownedBroker.close();
  }
}
