// SPDX-License-Identifier: Apache-2.0
// The JSON calls a page made, described so that they can be made again without the page.
import type {
  CapturedApiExchange,
  EgressPolicy,
  ExportedApiEndpoint,
  ExportedApiSpec,
} from "@belljar/contracts";
import { commonJsonSchema } from "./json-schema.ts";
import { asRefusal, request } from "./request.ts";

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const ID = /^(?:\d+|[0-9a-f]{16,})$/i;

export function exportApiSpec(
  exchanges: readonly CapturedApiExchange[],
  sourceUrl: string,
  redactedFields: readonly string[] = [],
): ExportedApiSpec {
  const calls = exchanges
    .filter(({ origin, contentType, status }) => origin && status > 0 && /json/i.test(contentType))
    .map((call) => ({ ...call, ...templatizePathname(call.pathname) }));
  const byEndpoint = Map.groupBy(calls, ({ method, origin, template }) => `${method} ${origin}${template}`);
  const endpoints = [...byEndpoint.values()].flatMap((samples, index): ExportedApiEndpoint[] => {
    const [first] = samples;
    if (!first) return [];
    const bodies = samples.flatMap(({ requestBody }) => (requestBody === undefined ? [] : [requestBody]));
    return [
      {
        id: `ep_${index + 1}`,
        method: first.method,
        urlTemplate: `${first.origin}${first.template}`,
        origin: first.origin,
        sampleUrl: first.url,
        pathParams: first.params,
        // Of a parameter seen with several values, the first.
        queryParams: Object.assign({}, ...samples.map(({ queryParams }) => queryParams).reverse()),
        ...(bodies.length ? { bodySchema: commonJsonSchema(bodies) } : {}),
        responseSchema: commonJsonSchema(samples.map(({ responseBody }) => responseBody)),
        contentType: first.contentType,
        authRequired: samples.some(({ authRequired }) => authRequired),
        statusCodes: [...new Set(samples.map(({ status }) => status))].sort((a, b) => a - b),
        sampleCount: samples.length,
        ...splitReplayHeaders(samples.map(({ requestHeaders }) => requestHeaders)),
      },
    ];
  });
  const generatedAt = new Date().toISOString();
  return {
    version: "1.0",
    generatedAt,
    sourceUrl,
    endpoints,
    redactedFields: [...new Set(redactedFields)].sort(),
  };
}

/** `/orders/1042` as `/orders/{orderId}`. */
export function templatizePathname(pathname: string): { template: string; params: string[] } {
  const params: string[] = [];
  const segments = pathname.split("/");
  const template = segments.map((segment, index) => {
    if (!UUID.test(segment) && !ID.test(segment)) return segment;
    const noun = segments[index - 1]?.replace(/s$/, "").replace(/[^a-zA-Z0-9]/g, "") || "item";
    const name = `${noun}${UUID.test(segment) ? "Uuid" : "Id"}`;
    params.push(params.includes(name) ? `${name}${params.length}` : name);
    return `{${params.at(-1)}}`;
  });
  return { template: template.join("/") || "/", params };
}

const STANDARD_HEADERS = new Set(["accept", "content-type", "accept-language"]);
/** Added by the browser, not the page, so a replay does not need them. */
const BROWSER_HEADER =
  /^(?:sec-.+|:.+|user-agent|accept-encoding|referer|origin|host|connection|content-length|priority|dnt|cache-control|pragma|upgrade-insecure-requests|if-.+|range)$/;
/** A run long and mixed enough to be a key, token, or id rather than a setting. */
const OPAQUE_VALUE = /(?=[A-Za-z0-9]*[0-9])(?=[A-Za-z0-9]*[A-Za-z])[A-Za-z0-9]{16,}/;

/** What a page sent with one endpoint's calls: headers that can be sent again, and the names of the others. */
function splitReplayHeaders(samples: readonly Readonly<Record<string, string>>[]) {
  const sent = samples
    .flatMap((headers) => Object.entries(headers))
    .map(([name, value]) => [name.toLowerCase(), value] as const)
    .filter(([name]) => !BROWSER_HEADER.test(name));
  const replayHeaders: Record<string, string> = {};
  const omittedHeaders: string[] = [];
  for (const [name, seen] of Map.groupBy(sent, ([header]) => header)) {
    const [value = "", ...others] = new Set(seen.map((entry) => entry[1]));
    const isSetting =
      !others.length &&
      value.length <= 64 &&
      !value.includes("[REDACTED") &&
      !UUID.test(value) &&
      !OPAQUE_VALUE.test(value);
    if (STANDARD_HEADERS.has(name) || isSetting) replayHeaders[name] = value;
    else omittedHeaders.push(name);
  }
  replayHeaders.accept ||= "application/json";
  return { replayHeaders, ...(omittedHeaders.length ? { omittedHeaders: omittedHeaders.sort() } : {}) };
}

export interface ReplayApiOptions {
  readonly params?: Readonly<Record<string, string>>;
  readonly query?: Readonly<Record<string, string>>;
  readonly body?: unknown;
  readonly headers?: Readonly<Record<string, string>>;
  /** For the call and every redirect. Default: any public site, and nothing private. */
  readonly egressPolicy?: EgressPolicy;
  /** Default 4 MiB. */
  readonly maxResponseBytes?: number;
  /** Redirects included. Default 30 s. */
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface ReplayApiResult<T = unknown> {
  url: string;
  status: number;
  ok: boolean;
  headers: Record<string, string>;
  body: T;
  durationMs: number;
}

/** Makes one endpoint's call again, without the page. */
export async function replayApiEndpoint<T = unknown>(
  { method, origin, urlTemplate, sampleUrl, replayHeaders }: ExportedApiEndpoint,
  options: ReplayApiOptions = {},
): Promise<ReplayApiResult<T>> {
  const { params = {}, query = {}, body, maxResponseBytes = 4 * 1024 * 1024, timeoutMs = 30_000 } = options;
  const target = new URL(sampleUrl);
  if (Object.keys(params).length)
    target.pathname = urlTemplate
      .slice(origin.length)
      .replace(/\{([^}]+)\}/g, (unset, name) =>
        name in params ? encodeURIComponent(params[name] ?? "") : unset,
      );
  for (const [name, value] of Object.entries(query)) target.searchParams.set(name, value);
  const hasBody = body !== undefined && method !== "GET" && method !== "HEAD";
  const startedAtMs = performance.now();
  const reply = await request(target.href, {
    policy: options.egressPolicy ?? { allowPublicInternet: true },
    method,
    headers: {
      ...(hasBody ? { "content-type": "application/json" } : {}),
      ...replayHeaders,
      ...options.headers,
    },
    ...(hasBody ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}),
    maxBytes: maxResponseBytes,
    timeoutMs,
    signal: options.signal,
  }).catch((error: unknown) => {
    throw asRefusal(target.href, error);
  });
  const { status, url } = reply;
  const text = reply.body.toString();
  const headers = Object.fromEntries(
    Object.entries(reply.headers).map(([name, value = ""]) => [name, [value].flat().join(", ")]),
  );
  return {
    url,
    status,
    ok: status >= 200 && status < 300,
    headers,
    body: (headers["content-type"]?.includes("json") ? JSON.parse(text) : text) as T,
    durationMs: Math.round(performance.now() - startedAtMs),
  };
}
