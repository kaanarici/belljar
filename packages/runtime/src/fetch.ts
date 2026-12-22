// SPDX-License-Identifier: Apache-2.0
// Reading a page without a browser: `belljar fetch`, `browser.fetch()`, `POST /v1/fetch` and `browser_fetch`.
import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib";
import { BelljarError, type EgressMeteringStats, type RemoteFetchFormat } from "@belljar/contracts";
import { type EgressOptions, EgressStop, redactHeaders, redactUrl } from "@belljar/engine";
import { extractHtmlDocument } from "./markdown.ts";
import type { EncryptedProfileStore } from "./profiles.ts";
import { cookieHeaderFor, request } from "./request.ts";

const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
export const MAX_FETCH_MAX_BYTES = 10 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 15_000;
const USER_AGENT = "BelljarFetch/1.0 (+https://github.com/kaanarici/belljar)";

export type FetchOutputFormat = RemoteFetchFormat;

export type FetchPolicyErrorCode =
  | "origin_not_allowed"
  | "ssrf_blocked"
  | "redirect_blocked"
  | "read_only_blocked"
  | "response_too_large"
  | "invalid_url"
  | "fetch_failed";

export class FetchPolicyError extends BelljarError {
  constructor(
    readonly code: FetchPolicyErrorCode,
    message: string,
    /** What exactly was refused, for example `ssrf_private_ip_blocked`. */
    readonly detail?: string,
    options: { cause?: unknown; retryable?: boolean } = {},
  ) {
    super(message, options);
    this.name = "FetchPolicyError";
  }
}

export interface FetchPageOptions extends EgressOptions {
  /** `"*"` is any public site; private and loopback addresses stay blocked. */
  readonly allowedOrigins?: readonly string[];
  readonly allowLoopbackOrigins?: readonly string[];
  /** Only GET, HEAD and OPTIONS. */
  readonly readOnly?: boolean;
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string | Uint8Array;
  readonly format?: FetchOutputFormat;
  /** A saved login, whose cookies go only to the sites it was saved for. */
  readonly profile?: {
    readonly store: EncryptedProfileStore;
    readonly profileId: string;
    readonly principalId?: string;
  };
  readonly maxBytes?: number;
  readonly maxRedirects?: number;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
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
  readonly headers: Readonly<Record<string, string>>;
  readonly egressMeteringStats: EgressMeteringStats;
}

const CODES: ReadonlyArray<readonly [RegExp, FetchPolicyErrorCode]> = [
  [/^dns_/, "fetch_failed"],
  [/^(?:max_)?redirect/, "redirect_blocked"],
  [/^ssrf_/, "ssrf_blocked"],
  [/^origin_not_allowed$/, "origin_not_allowed"],
  [/^readonly_/, "read_only_blocked"],
  [/^response_too_large$/, "response_too_large"],
  [/^invalid_url$/, "invalid_url"],
];

function asFetchError(rawUrl: string, error: unknown): FetchPolicyError {
  if (error instanceof FetchPolicyError) return error;
  const reason = error instanceof EgressStop ? error.reason : (error as Error).message;
  const code = CODES.find(([pattern]) => pattern.test(reason))?.[1] ?? "fetch_failed";
  const message = `${code === "fetch_failed" ? "Could not fetch" : "Blocked"} ${redactUrl(rawUrl)} (${reason})`;
  const detail = reason.replace(/^redirect_/, "");
  return new FetchPolicyError(code, message, detail, { cause: error, retryable: code === "fetch_failed" });
}

async function openProfile({
  store,
  profileId,
  principalId = "local-user",
}: Required<FetchPageOptions>["profile"]) {
  const profile = await store.loadAsync({ principalId, profileId });
  if (!profile)
    throw new FetchPolicyError("fetch_failed", `Profile "${profileId}" not found for "${principalId}"`);
  const origins = new Set(profile.metadata.allowedOrigins.map((origin) => URL.parse(origin)?.origin));
  return (url: URL) => (origins.has(url.origin) ? cookieHeaderFor(profile.data.cookies, url) : undefined);
}

function decompress(body: Buffer, encoding: string, maxOutputLength: number): Buffer {
  const unpack = { gzip: gunzipSync, deflate: inflateSync, br: brotliDecompressSync }[encoding];
  if (!unpack) return body;
  try {
    return unpack(body, { maxOutputLength });
  } catch (error) {
    const isTooLarge = (error as { code?: string }).code === "ERR_BUFFER_TOO_LARGE";
    throw new EgressStop(isTooLarge ? "response_too_large" : `the ${encoding} answer is damaged`);
  }
}

export async function fetchPage(rawUrl: string, options: FetchPageOptions = {}): Promise<FetchPageResult> {
  const startedAtMs = performance.now();
  const { format = "markdown", allowedOrigins, allowLoopbackOrigins, readOnly, profile, ...rest } = options;
  const { maxBytes = DEFAULT_MAX_BYTES, timeoutMs = DEFAULT_TIMEOUT_MS } = options;
  if (!["markdown", "text", "html", "json"].includes(format))
    throw new FetchPolicyError("fetch_failed", `Unsupported format: ${format}`);
  const cookiesFor = profile && (await openProfile(profile));
  try {
    const reply = await request(rawUrl, {
      ...rest,
      policy: { allowedOrigins, allowLoopbackOrigins, readOnly },
      method: options.method?.trim().toUpperCase(),
      headers: { "accept-encoding": "identity", "user-agent": USER_AGENT, ...options.headers },
      maxBytes: Math.min(maxBytes, MAX_FETCH_MAX_BYTES),
      timeoutMs,
      cookiesFor,
    });
    const { status, headers, url: finalUrl, redirectCount, usage: egressMeteringStats } = reply;
    const contentType = headers["content-type"] ?? "";
    const body = decompress(reply.body, headers["content-encoding"]?.trim().toLowerCase() ?? "", maxBytes);
    const text = body.toString();
    return {
      url: rawUrl,
      finalUrl,
      status,
      contentType,
      format,
      ...read(text, contentType, format),
      bytes: body.length,
      truncated: false,
      redirectCount,
      headers: redactHeaders(headers),
      durationMs: Math.round(performance.now() - startedAtMs),
      egressMeteringStats,
    };
  } catch (error) {
    throw asFetchError(rawUrl, error);
  }
}

function read(text: string, contentType: string, format: FetchOutputFormat) {
  if (format === "json") {
    try {
      const json: unknown = JSON.parse(text);
      return { content: JSON.stringify(json, null, 2), json };
    } catch (error) {
      throw new FetchPolicyError("fetch_failed", `Response is not valid JSON: ${(error as Error).message}`);
    }
  }
  if (/text\/(?:plain|markdown)|application\/json/i.test(contentType)) return { content: text };
  const { title, ...page } = extractHtmlDocument(text);
  return { title, content: format === "html" ? text : page[format] };
}
