// SPDX-License-Identifier: Apache-2.0
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import type * as Contracts from "@belljar/contracts";
import { EgressRefusedError } from "@belljar/contracts";
import { parseTargetUrl, redactUrl } from "@belljar/engine";
import { leavesSite, resolveAndValidateTarget } from "@belljar/engine/internal";
import { inferJsonSchema, mergeSchemas, splitReplayHeaders, templatizePathname } from "./api-schema.ts";
import { crossesOrigins } from "./fetch/transport.ts";

export { inferJsonSchema, templatizePathname } from "./api-schema.ts";

export function exportApiSpec(
  exchanges: readonly Contracts.CapturedApiExchange[],
  sourceUrl: string,
  redactedFields: readonly string[] = [],
): Contracts.ExportedApiSpec {
  const groups = new Map<
    string,
    {
      method: string;
      origin: string;
      urlTemplate: string;
      sampleUrl: string;
      pathParams: string[];
      queryParams: Record<string, string>;
      bodySchema?: Contracts.JsonSchemaSummary;
      responseSchema: Contracts.JsonSchemaSummary;
      contentType: string;
      authRequired: boolean;
      statusCodes: Set<number>;
      sampleCount: number;
      requestHeaders: Record<string, string>[];
    }
  >();

  for (const ex of exchanges) {
    if (!ex.origin || !ex.contentType.toLowerCase().includes("json")) continue;
    if (ex.status <= 0) continue;

    const { template, params } = templatizePathname(ex.pathname);
    const urlTemplate = `${ex.origin}${template}`;
    const key = `${ex.method} ${urlTemplate}`;
    const respSchema = inferJsonSchema(ex.responseBody);
    const bodySchema = ex.requestBody !== undefined ? inferJsonSchema(ex.requestBody) : undefined;

    const existing = groups.get(key);
    if (!existing) {
      groups.set(key, {
        method: ex.method,
        origin: ex.origin,
        urlTemplate,
        sampleUrl: ex.url,
        pathParams: params,
        queryParams: { ...ex.queryParams },
        ...(bodySchema ? { bodySchema } : {}),
        responseSchema: respSchema,
        contentType: ex.contentType,
        authRequired: ex.authRequired,
        statusCodes: new Set([ex.status]),
        sampleCount: 1,
        requestHeaders: [ex.requestHeaders],
      });
    } else {
      existing.sampleCount += 1;
      existing.requestHeaders.push(ex.requestHeaders);
      existing.statusCodes.add(ex.status);
      existing.authRequired = existing.authRequired || ex.authRequired;
      existing.responseSchema = mergeSchemas(existing.responseSchema, respSchema);
      if (bodySchema) {
        existing.bodySchema = existing.bodySchema
          ? mergeSchemas(existing.bodySchema, bodySchema)
          : bodySchema;
      }
      for (const [qk, qv] of Object.entries(ex.queryParams)) {
        if (!(qk in existing.queryParams)) existing.queryParams[qk] = qv;
      }
    }
  }

  const endpoints: Contracts.ExportedApiEndpoint[] = [];
  let idx = 1;
  for (const g of groups.values()) {
    endpoints.push({
      id: `ep_${idx++}`,
      method: g.method,
      urlTemplate: g.urlTemplate,
      origin: g.origin,
      sampleUrl: g.sampleUrl,
      pathParams: g.pathParams,
      queryParams: g.queryParams,
      ...(g.bodySchema ? { bodySchema: g.bodySchema } : {}),
      responseSchema: g.responseSchema,
      contentType: g.contentType,
      authRequired: g.authRequired,
      statusCodes: [...g.statusCodes].sort((a, b) => a - b),
      sampleCount: g.sampleCount,
      ...splitReplayHeaders(g.requestHeaders),
    });
  }

  const spec: Contracts.ExportedApiSpec = {
    version: "1.0",
    generatedAt: new Date().toISOString(),
    sourceUrl,
    endpoints,
    redactedFields: [...new Set(redactedFields)].sort(),
  };

  Object.defineProperty(spec, "toWebMcpTools", {
    value: () => toWebMcpTools(spec),
    enumerable: false,
    configurable: true,
    writable: false,
  });

  return spec;
}

function summaryToWebMcpSchema(summary: Contracts.JsonSchemaSummary, depth = 0): Contracts.WebMcpJsonSchema {
  if (depth > 8) return { type: "string" };
  if (summary.type === "mixed") {
    return { type: "string", ...(summary.nullable ? { nullable: true } : {}) };
  }
  if (summary.type === "array") {
    return {
      type: "array",
      items: summary.items ? summaryToWebMcpSchema(summary.items, depth + 1) : { type: "string" },
      ...(summary.nullable ? { nullable: true } : {}),
    };
  }
  if (summary.type === "object") {
    const properties: Record<string, Contracts.WebMcpJsonSchema> = {};
    for (const [k, v] of Object.entries(summary.properties ?? {})) {
      properties[k] = summaryToWebMcpSchema(v, depth + 1);
    }
    return {
      type: "object",
      properties,
      ...(summary.required && summary.required.length > 0 ? { required: [...summary.required] } : {}),
      ...(summary.nullable ? { nullable: true } : {}),
    };
  }
  return {
    type: summary.type,
    ...(summary.nullable ? { nullable: true } : {}),
  };
}

function buildWebMcpToolName(ep: Contracts.ExportedApiEndpoint, seen: Set<string>): string {
  let pathname = ep.urlTemplate;
  try {
    pathname = decodeURIComponent(new URL(ep.urlTemplate).pathname);
  } catch {
    // use raw template
  }
  const tokens = pathname
    .split("/")
    .filter(Boolean)
    .map((seg) => {
      if (seg.startsWith("{") && seg.endsWith("}")) {
        const param = seg
          .slice(1, -1)
          .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
          .replace(/[^a-zA-Z0-9]+/g, "_")
          .toLowerCase();
        return `by_${param}`;
      }
      return seg.replace(/[^a-zA-Z0-9]+/g, "_").toLowerCase();
    })
    .filter(Boolean);

  const base = `${ep.method.toLowerCase()}_${tokens.join("_") || ep.id}`.replace(/_+/g, "_").slice(0, 64);
  if (!seen.has(base)) {
    seen.add(base);
    return base;
  }
  let suffix = 2;
  while (seen.has(`${base}_${suffix}`)) {
    suffix++;
  }
  const unique = `${base}_${suffix}`;
  seen.add(unique);
  return unique;
}

export function toWebMcpTools(spec: Contracts.ExportedApiSpec): Contracts.WebMcpToolDescriptor[] {
  const seenNames = new Set<string>();
  const tools: Contracts.WebMcpToolDescriptor[] = [];

  for (const ep of spec.endpoints) {
    const name = buildWebMcpToolName(ep, seenNames);
    let pathname = ep.urlTemplate;
    try {
      pathname = decodeURIComponent(new URL(ep.urlTemplate).pathname);
    } catch {
      // keep urlTemplate
    }

    const properties: Record<string, Contracts.WebMcpJsonSchema> = {};
    const required = new Set<string>();

    for (const p of ep.pathParams) {
      properties[p] = { type: "string", description: `Path parameter ${p}` };
      required.add(p);
    }

    for (const [qk, qv] of Object.entries(ep.queryParams)) {
      if (!(qk in properties)) {
        properties[qk] = {
          type: "string",
          description: `Query parameter ${qk}`,
          ...(qv && qv !== "[REDACTED]" ? { default: qv } : {}),
        };
      }
    }

    if (ep.bodySchema) {
      if (ep.bodySchema.type === "object" && ep.bodySchema.properties) {
        const bodyReq = new Set(ep.bodySchema.required ?? []);
        for (const [bk, bv] of Object.entries(ep.bodySchema.properties)) {
          const propKey = bk in properties ? `body_${bk}` : bk;
          properties[propKey] = summaryToWebMcpSchema(bv);
          if (bodyReq.has(bk)) required.add(propKey);
        }
      } else {
        properties.body = summaryToWebMcpSchema(ep.bodySchema);
      }
    }

    const reqList = [...required].sort();
    tools.push({
      name,
      description: `${ep.method} ${pathname} on ${ep.origin}${ep.authRequired ? " (auth required)" : ""}`,
      inputSchema: {
        type: "object",
        properties,
        ...(reqList.length > 0 ? { required: reqList } : {}),
      },
      source: "exported_api",
      action: ep.urlTemplate,
      method: ep.method,
      readOnlyHint: ep.method === "GET" || ep.method === "HEAD",
    });
  }

  return tools;
}

export interface ReplayApiOptions {
  params?: Record<string, string>;
  query?: Record<string, string>;
  body?: unknown;
  headers?: Record<string, string>;
  /**
   * Egress policy for the replay and every redirect hop. Defaults to public internet only:
   * private, loopback, link-local, CGNAT, and cloud metadata IPs stay blocked unless the
   * caller passes `allowLoopbackOrigins` or `allowPrivateIps`.
   */
  egressPolicy?: Contracts.EgressPolicy;
  /** Largest response body accepted, per hop; a bigger one fails the replay. Default 4 MiB. */
  maxResponseBytes?: number;
  /** Deadline for the whole replay, redirects included. Default 30 s. */
  timeoutMs?: number;
  /** Aborts the replay; it rejects with the signal's reason. */
  signal?: AbortSignal;
  /** Re-computes the `Cookie` header for each hop (including same-origin redirects). */
  cookieHeaderForUrl?: (url: URL) => string | undefined;
}

const DEFAULT_REPLAY_EGRESS: Contracts.EgressPolicy = { allowPublicInternet: true };
const DEFAULT_REPLAY_MAX_BYTES = 4 * 1024 * 1024;
const DEFAULT_REPLAY_TIMEOUT_MS = 30_000;
const MAX_REPLAY_REDIRECTS = 5;

export interface ReplayApiResult<T = unknown> {
  url: string;
  status: number;
  ok: boolean;
  headers: Record<string, string>;
  body: T;
  durationMs: number;
}

interface ReplayResponse {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
}

function deleteHeader(headers: Record<string, string>, drop: (lowerName: string) => boolean): void {
  for (const key of Object.keys(headers)) {
    if (drop(key.toLowerCase())) delete headers[key];
  }
}

/** One HTTP exchange that connects only to `pin` (the IP the egress check validated); DNS is never re-resolved. */
function pinnedRequest(
  url: URL,
  pin: { ip: string; family: 4 | 6 },
  method: string,
  headers: Record<string, string>,
  body: string | undefined,
  maxBytes: number,
  signal: AbortSignal,
): Promise<ReplayResponse> {
  const secure = url.protocol === "https:";
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const req = (secure ? https : http).request(
      url,
      {
        method,
        headers,
        agent: false,
        lookup: (_hostname, options, callback) =>
          process.nextTick(() =>
            options.all
              ? callback(null, [{ address: pin.ip, family: pin.family }])
              : callback(null, pin.ip, pin.family),
          ),
        ...(secure && isIP(url.hostname) === 0 ? { servername: url.hostname } : {}),
      },
      (res) => {
        const chunks: Buffer[] = [];
        let received = 0;
        const tooLarge = (): void => {
          req.destroy();
          reject(new Error(`replay response exceeded ${maxBytes} bytes`));
        };
        if (Number(res.headers["content-length"] ?? 0) > maxBytes) {
          tooLarge();
          return;
        }
        res.on("data", (chunk: Buffer) => {
          received += chunk.length;
          if (received > maxBytes) tooLarge();
          else chunks.push(chunk);
        });
        res.on("error", reject);
        res.on("end", () => {
          const flat: Record<string, string> = {};
          for (const [k, v] of Object.entries(res.headers)) {
            if (v !== undefined) flat[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : v;
          }
          resolve({ status: res.statusCode ?? 0, headers: flat, body: Buffer.concat(chunks) });
        });
      },
    );
    const abort = (): void => {
      req.destroy();
      reject(signal.reason);
    };
    signal.addEventListener("abort", abort, { once: true });
    req.on("close", () => signal.removeEventListener("abort", abort));
    req.on("error", reject);
    req.end(body);
  });
}

export async function replayApiEndpoint<T = unknown>(
  endpoint: Contracts.ExportedApiEndpoint,
  options: ReplayApiOptions = {},
): Promise<ReplayApiResult<T>> {
  let targetUrl = endpoint.sampleUrl;
  let preservedSearch: URLSearchParams | null = null;
  const hasPathParams = Boolean(options.params && Object.keys(options.params).length > 0);
  if (hasPathParams && options.params) {
    try {
      const sampleParsed = new URL(endpoint.sampleUrl);
      if (sampleParsed.searchParams.size > 0) {
        preservedSearch = new URLSearchParams(sampleParsed.searchParams);
      }
    } catch {
      // fall back to endpoint.queryParams below
    }
    targetUrl = endpoint.urlTemplate;
    for (const [k, v] of Object.entries(options.params)) {
      targetUrl = targetUrl.replace(`{${k}}`, encodeURIComponent(v));
    }
  }

  const parsed = new URL(targetUrl);
  if (preservedSearch) {
    for (const [k, v] of preservedSearch.entries()) {
      if (!parsed.searchParams.has(k)) {
        parsed.searchParams.append(k, v);
      }
    }
  } else if (hasPathParams && endpoint.queryParams) {
    for (const [k, v] of Object.entries(endpoint.queryParams)) {
      if (!parsed.searchParams.has(k)) {
        parsed.searchParams.set(k, v);
      }
    }
  }
  if (options.query) {
    for (const [k, v] of Object.entries(options.query)) {
      parsed.searchParams.set(k, v);
    }
  }

  const headers: Record<string, string> = {
    ...endpoint.replayHeaders,
    ...(options.headers ?? {}),
  };
  let method = endpoint.method;
  let body: string | undefined;
  if (options.body !== undefined && method !== "GET" && method !== "HEAD") {
    body = typeof options.body === "string" ? options.body : JSON.stringify(options.body);
    if (!Object.keys(headers).some((k) => k.toLowerCase() === "content-type")) {
      headers["content-type"] = "application/json";
    }
  }

  const policy = options.egressPolicy ?? DEFAULT_REPLAY_EGRESS;
  const maxBytes = options.maxResponseBytes ?? DEFAULT_REPLAY_MAX_BYTES;
  const deadline = AbortSignal.timeout(options.timeoutMs ?? DEFAULT_REPLAY_TIMEOUT_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  const t0 = performance.now();
  let url = parsed;
  let res: ReplayResponse;
  for (let hop = 0; ; hop++) {
    const target = parseTargetUrl(url.toString());
    if (!target) throw new EgressRefusedError(redactUrl(url.toString()), "unsupported_scheme");
    const validation = await resolveAndValidateTarget(target, policy, false);
    if (!validation.allowed) throw new EgressRefusedError(redactUrl(url.toString()), validation.reason);
    signal.throwIfAborted();
    if (options.cookieHeaderForUrl) {
      deleteHeader(headers, (k) => k === "cookie");
      const cookie = options.cookieHeaderForUrl(url);
      if (cookie) headers.cookie = cookie;
    }
    res = await pinnedRequest(url, validation, method, headers, body, maxBytes, signal);
    const location = res.headers.location;
    if (res.status < 300 || res.status >= 400 || !location) break;
    if (hop >= MAX_REPLAY_REDIRECTS) throw new Error(`replay exceeded ${MAX_REPLAY_REDIRECTS} redirects`);
    const next = new URL(location, url);
    const nextTarget = parseTargetUrl(next.toString());
    if (policy.followOffsiteRedirects === false && nextTarget && leavesSite(target, nextTarget))
      throw new EgressRefusedError(redactUrl(url.toString()), "offsite_redirect_blocked");
    if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === "POST")) {
      method = "GET";
      body = undefined;
      deleteHeader(headers, (k) => k === "content-type");
    }
    if (next.origin !== url.origin) deleteHeader(headers, (k) => !crossesOrigins(k, body !== undefined));
    url = next;
  }
  const text = res.body.toString("utf8");
  const contentType = res.headers["content-type"] ?? "";
  return {
    url: url.toString(),
    status: res.status,
    ok: res.status >= 200 && res.status < 300,
    headers: res.headers,
    body: (contentType.includes("json") ? JSON.parse(text) : text) as T,
    durationMs: Math.max(1, Math.round(performance.now() - t0)),
  };
}
