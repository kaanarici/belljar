// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import http from "node:http";
import tls from "node:tls";
import type { UpstreamProxyConfig } from "@belljar/contracts";
import { inferGeoFromUpstreamProxy, normalizeGeoCode, type ProxyGeoHint } from "./persona.ts";

export interface ProbeUpstreamProxyGeoOptions {
  /** Override probe endpoint (default `https://ipinfo.io/json`; mainly for local/offline tests). */
  probeUrl?: string;
  /** Override timeout in milliseconds (default `proxy.probeTimeoutMs ?? 3_000`, capped at 10,000 ms). */
  timeoutMs?: number;
  /** Cache TTL in milliseconds (default 300,000 ms / 5 minutes). Set `0` to bypass cache. */
  cacheTtlMs?: number;
  /** Skip TLS certificate verification (only for local self-signed test servers). */
  rejectUnauthorized?: boolean;
}

const DEFAULT_PROBE_URL = "https://ipinfo.io/json";
const DEFAULT_TIMEOUT_MS = 3_000;
const MAX_TIMEOUT_MS = 10_000;
const DEFAULT_CACHE_TTL_MS = 5 * 60_000;
const MAX_PROBE_RESPONSE_BYTES = 16 * 1024;
const MAX_CACHE_ENTRIES = 128;

interface CachedProbe {
  hint: ProxyGeoHint;
  expiresAtMs: number;
}

const probeCache = new Map<string, CachedProbe>();
const probeInFlight = new Map<string, Promise<ProxyGeoHint>>();

export function clearProxyGeoProbeCache(): void {
  probeCache.clear();
  probeInFlight.clear();
}

function cacheKeyFor(proxy: UpstreamProxyConfig, probeUrl: string): string {
  // Hash proxy URL so credentials never sit in plaintext map keys or stack dumps.
  const digest = createHash("sha256").update(proxy.url, "utf8").digest("hex").slice(0, 32);
  return `${digest}|${probeUrl}`;
}

function buildProxyAuthHeader(proxyUrl: URL): string | undefined {
  if (!proxyUrl.username && !proxyUrl.password) return undefined;
  const user = decodeURIComponent(proxyUrl.username);
  const pass = decodeURIComponent(proxyUrl.password);
  return `Basic ${Buffer.from(`${user}:${pass}`, "utf8").toString("base64")}`;
}

function isValidTimeZone(value: string): boolean {
  try {
    Intl.DateTimeFormat(undefined, { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

function parseGeoProbePayload(rawBody: string): ProxyGeoHint {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== "object") return {};
  const obj = parsed as Record<string, unknown>;
  const rawCountry =
    typeof obj.country === "string"
      ? obj.country
      : typeof obj.countryCode === "string"
        ? obj.countryCode
        : typeof obj.country_code === "string"
          ? obj.country_code
          : undefined;
  const rawRegion =
    typeof obj.region_code === "string"
      ? obj.region_code
      : typeof obj.regionCode === "string"
        ? obj.regionCode
        : undefined;
  const regionalGeo = rawCountry && rawRegion ? normalizeGeoCode(`${rawCountry}-${rawRegion}`) : undefined;
  const geo = regionalGeo ?? normalizeGeoCode(rawCountry);
  const rawTz =
    typeof obj.timezone === "string"
      ? obj.timezone
      : typeof obj.timeZone === "string"
        ? obj.timeZone
        : undefined;
  const timeZone = rawTz && isValidTimeZone(rawTz) ? rawTz : undefined;
  return {
    ...(geo ? { geo } : {}),
    ...(timeZone ? { timeZone } : {}),
  };
}

function readBoundedResponse(res: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(Buffer.concat(chunks).toString("utf8"));
    };
    res.on("data", (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      total += buf.byteLength;
      if (total > MAX_PROBE_RESPONSE_BYTES) {
        res.destroy();
        finish(new Error("geo_probe_response_too_large"));
        return;
      }
      chunks.push(buf);
    });
    res.on("end", () => finish());
    res.on("error", (err) => finish(err));
  });
}

function fetchViaHttpProxy(
  proxyUrl: URL,
  targetUrl: URL,
  timeoutMs: number,
  rejectUnauthorized: boolean,
): Promise<string> {
  const proxyPort = proxyUrl.port ? Number(proxyUrl.port) : proxyUrl.protocol === "https:" ? 443 : 80;
  const proxyAuth = buildProxyAuthHeader(proxyUrl);

  if (targetUrl.protocol === "http:") {
    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (err?: Error, body?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve(body ?? "");
      };
      const headers: Record<string, string> = {
        host: targetUrl.host,
        accept: "application/json",
        connection: "close",
      };
      if (proxyAuth) headers["proxy-authorization"] = proxyAuth;
      const req = http.request(
        {
          host: proxyUrl.hostname,
          port: proxyPort,
          method: "GET",
          path: targetUrl.toString(),
          headers,
          agent: false,
        },
        (res) => {
          if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
            res.resume();
            done(new Error(`geo_probe_http_${res.statusCode ?? 0}`));
            return;
          }
          void readBoundedResponse(res).then(
            (body) => done(undefined, body),
            (err) => done(err instanceof Error ? err : new Error(String(err))),
          );
        },
      );
      const timer = setTimeout(() => {
        req.destroy();
        done(new Error("geo_probe_timeout"));
      }, timeoutMs);
      timer.unref?.();
      req.on("error", (err) => done(err));
      req.end();
    });
  }

  const targetPort = targetUrl.port ? Number(targetUrl.port) : 443;
  const authority = `${targetUrl.hostname}:${targetPort}`;

  return new Promise((resolve, reject) => {
    let settled = false;
    let tlsSocket: tls.TLSSocket | undefined;
    let innerReq: http.ClientRequest | undefined;
    const done = (err?: Error, body?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) {
        innerReq?.destroy();
        tlsSocket?.destroy();
        reject(err);
      } else {
        resolve(body ?? "");
      }
    };
    const connectHeaders: Record<string, string> = { host: authority };
    if (proxyAuth) connectHeaders["proxy-authorization"] = proxyAuth;
    const connectReq = http.request({
      host: proxyUrl.hostname,
      port: proxyPort,
      method: "CONNECT",
      path: authority,
      headers: connectHeaders,
      agent: false,
    });
    const timer = setTimeout(() => {
      connectReq.destroy();
      done(new Error("geo_probe_timeout"));
    }, timeoutMs);
    timer.unref?.();

    connectReq.on("connect", (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        done(new Error(`geo_probe_connect_${res.statusCode ?? 0}`));
        return;
      }
      tlsSocket = tls.connect({
        socket,
        servername: targetUrl.hostname,
        rejectUnauthorized,
      });
      tlsSocket.on("error", (err) => done(err));
      tlsSocket.once("secureConnect", () => {
        if (settled || !tlsSocket) return;
        const activeSocket = tlsSocket;
        innerReq = http.request(
          {
            host: targetUrl.hostname,
            port: targetPort,
            method: "GET",
            path: `${targetUrl.pathname}${targetUrl.search}`,
            headers: {
              host: targetUrl.host,
              accept: "application/json",
              connection: "close",
            },
            createConnection: () => activeSocket,
            agent: false,
          },
          (innerRes) => {
            if (!innerRes.statusCode || innerRes.statusCode < 200 || innerRes.statusCode >= 300) {
              innerRes.resume();
              done(new Error(`geo_probe_http_${innerRes.statusCode ?? 0}`));
              return;
            }
            void readBoundedResponse(innerRes).then(
              (body) => {
                activeSocket.destroy();
                done(undefined, body);
              },
              (err) => done(err instanceof Error ? err : new Error(String(err))),
            );
          },
        );
        innerReq.on("error", (err) => done(err));
        innerReq.end();
      });
    });
    connectReq.on("error", (err) => done(err));
    connectReq.end();
  });
}

function storeCache(key: string, hint: ProxyGeoHint, ttlMs: number): void {
  if (ttlMs <= 0) return;
  if (probeCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = probeCache.keys().next().value;
    if (oldestKey !== undefined) probeCache.delete(oldestKey);
  }
  probeCache.set(key, { hint, expiresAtMs: Date.now() + ttlMs });
}

/**
 * Resolves exit geo/timezone for an upstream proxy. Uses zero-network `inferGeoFromUpstreamProxy`
 * first; only when nothing is inferred AND `proxy.probeGeo === true` does it run a bounded,
 * deduplicated, cached HTTP/HTTPS probe through the proxy (failing open to `{}` on error).
 */
export async function probeUpstreamProxyGeo(
  proxy?: UpstreamProxyConfig,
  options: ProbeUpstreamProxyGeoOptions = {},
): Promise<ProxyGeoHint> {
  if (!proxy) return {};
  const offline = inferGeoFromUpstreamProxy(proxy);
  if (offline.geo || offline.timeZone || offline.locale) {
    return offline;
  }
  if (!proxy.probeGeo) return {};

  let proxyUrl: URL;
  let targetUrl: URL;
  try {
    proxyUrl = new URL(proxy.url);
    targetUrl = new URL(options.probeUrl ?? DEFAULT_PROBE_URL);
  } catch {
    return {};
  }
  if (proxyUrl.protocol !== "http:") return {};
  if (targetUrl.protocol !== "http:" && targetUrl.protocol !== "https:") return {};

  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  const key = cacheKeyFor(proxy, targetUrl.toString());
  if (cacheTtlMs > 0) {
    const cached = probeCache.get(key);
    if (cached && cached.expiresAtMs > Date.now()) {
      return cached.hint;
    }
    if (cached) probeCache.delete(key);
  }

  const existing = probeInFlight.get(key);
  if (existing) return existing;

  const rawTimeout = options.timeoutMs ?? proxy.probeTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  const timeoutMs =
    typeof rawTimeout === "number" && Number.isFinite(rawTimeout)
      ? Math.min(MAX_TIMEOUT_MS, Math.max(100, rawTimeout))
      : DEFAULT_TIMEOUT_MS;
  const rejectUnauthorized = options.rejectUnauthorized ?? true;

  const task = fetchViaHttpProxy(proxyUrl, targetUrl, timeoutMs, rejectUnauthorized)
    .then((body) => {
      const hint = parseGeoProbePayload(body);
      if (hint.geo || hint.timeZone) {
        storeCache(key, hint, cacheTtlMs);
      }
      return hint;
    })
    .catch(() => ({}) as ProxyGeoHint)
    .finally(() => {
      if (probeInFlight.get(key) === task) {
        probeInFlight.delete(key);
      }
    });

  probeInFlight.set(key, task);
  return task;
}

/** Runs opt-in `probeUpstreamProxyGeo` when `proxy.probeGeo` is enabled and merges any missing geo fields. */
export async function resolveUpstreamProxyWithGeo(
  proxy: UpstreamProxyConfig | undefined,
  options: ProbeUpstreamProxyGeoOptions = {},
): Promise<UpstreamProxyConfig | undefined> {
  if (!proxy?.probeGeo) return proxy;
  const probed = await probeUpstreamProxyGeo(proxy, options);
  if (!probed.geo && !probed.timeZone && !probed.locale) return proxy;
  return {
    ...proxy,
    ...(probed.geo && !proxy.geo ? { geo: probed.geo } : {}),
    ...(probed.timeZone && !proxy.timeZone ? { timeZone: probed.timeZone } : {}),
    ...(probed.locale && !proxy.locale ? { locale: probed.locale } : {}),
  };
}
