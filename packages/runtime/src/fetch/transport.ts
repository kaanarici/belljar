// SPDX-License-Identifier: Apache-2.0
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib";
import { BelljarError, type SessionCookieState } from "@belljar/contracts";
import { redactUrl } from "@belljar/engine";
import { parseIpv6Bytes } from "@belljar/engine/internal";
import { extractHtmlDocument } from "./markdown.ts";
import { normalizeHostname } from "./policies.ts";

const CROSS_ORIGIN_SAFE = new Set(["accept", "accept-language", "accept-encoding", "user-agent"]);
export const BODY_HEADERS: ReadonlySet<string> = new Set(["content-type", "content-length"]);
/** Whether a caller's header may follow a redirect to another origin; any other may carry a credential. */
export const crossesOrigins = (lowerName: string, hasBody: boolean): boolean =>
  CROSS_ORIGIN_SAFE.has(lowerName) || (hasBody && BODY_HEADERS.has(lowerName));

export type FetchPolicyErrorCode =
  | "origin_not_allowed"
  | "policy_blocked"
  | "ssrf_blocked"
  | "redirect_blocked"
  | "read_only_blocked"
  | "response_too_large"
  | "invalid_url"
  | "fetch_failed";

export type FetchOutputFormat = "markdown" | "text" | "html" | "json";

export interface FetchErrorMeta {
  readonly url?: string;
  readonly detail?: string;
  readonly matchedRule?: string;
  readonly status?: number;
  readonly retryable?: boolean;
  readonly cause?: unknown;
}

export class FetchPolicyError extends BelljarError {
  readonly code: FetchPolicyErrorCode;
  readonly url?: string;
  readonly detail?: string;
  readonly matchedRule?: string;
  readonly status?: number;

  constructor(code: FetchPolicyErrorCode, message: string, meta: FetchErrorMeta = {}) {
    super(message, { retryable: meta.retryable ?? false, ...(meta.cause ? { cause: meta.cause } : {}) });
    this.name = "FetchPolicyError";
    this.code = code;
    if (meta.url !== undefined) this.url = meta.url;
    if (meta.detail !== undefined) this.detail = meta.detail;
    if (meta.matchedRule !== undefined) this.matchedRule = meta.matchedRule;
    if (meta.status !== undefined) this.status = meta.status;
  }
}

const REDACT_HEADER_RE =
  /^(?:authorization|proxy-authorization|cookie|set-cookie)$|(?:token|secret|api[-_]?key|session|password|passwd|credential)/i;
const URL_HEADERS = new Set(["location", "referer", "referrer"]);
const COOKIE_CTL_RE = /[\r\n\0]/;

export function redactResponseHeaders(raw: http.IncomingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v === undefined) continue;
    const key = k.toLowerCase();
    if (REDACT_HEADER_RE.test(key)) out[key] = "[REDACTED]";
    else if (URL_HEADERS.has(key)) out[key] = Array.isArray(v) ? v.map(redactUrl).join(", ") : redactUrl(v);
    else out[key] = Array.isArray(v) ? v.join(", ") : v;
  }
  return out;
}

function cookieMatchesHost(reqHost: string, domain: string): boolean {
  const raw = domain.trim().toLowerCase().replace(/\.+$/, "");
  if (!raw || raw.includes("..")) return false;
  if (isIP(reqHost) !== 0 || parseIpv6Bytes(reqHost) !== null) return raw.replace(/^\./, "") === reqHost;
  if (!raw.startsWith(".")) return reqHost === raw;
  const base = raw.slice(1);
  return Boolean(base) && (reqHost === base || reqHost.endsWith(`.${base}`));
}

/** Selects RFC 6265 cookies matching domain, path, secure, and unexpired rules for `url`. */
export function selectCookiesForRequest(
  cookies: readonly SessionCookieState[],
  url: URL,
  nowMs = Date.now(),
): string | undefined {
  const reqHost = normalizeHostname(url.hostname);
  const reqPath = url.pathname || "/";
  const nowSec = nowMs / 1000;
  const isHttps = url.protocol === "https:";
  const matched = cookies.filter((c) => {
    const cp = c.path || "/";
    const pathOk =
      reqPath === cp || (reqPath.startsWith(cp) && (cp.endsWith("/") || reqPath[cp.length] === "/"));
    return (
      Boolean(c.name) &&
      !COOKIE_CTL_RE.test(c.name) &&
      !COOKIE_CTL_RE.test(c.value) &&
      !(c.expires !== undefined && c.expires > 0 && c.expires <= nowSec) &&
      !(c.secure && !isHttps) &&
      cookieMatchesHost(reqHost, c.domain) &&
      pathOk
    );
  });
  if (matched.length === 0) return undefined;
  matched.sort((a, b) => (b.path || "/").length - (a.path || "/").length || a.name.localeCompare(b.name));
  return matched.map((c) => `${c.name}=${c.value}`).join("; ");
}

function defaultCookiePath(pathname: string): string {
  if (!pathname.startsWith("/")) return "/";
  const slash = pathname.lastIndexOf("/");
  return slash <= 0 ? "/" : pathname.slice(0, slash);
}

/** Parses `Set-Cookie` headers into host-validated RFC 6265 cookie entries for one origin. */
export function parseSetCookieHeaders(
  raw: string | readonly string[] | undefined,
  originUrl: URL,
  nowMs = Date.now(),
): SessionCookieState[] {
  if (!raw) return [];
  const list = Array.isArray(raw) ? raw : [raw];
  const reqHost = normalizeHostname(originUrl.hostname);
  const out: SessionCookieState[] = [];
  for (const header of list) {
    if (typeof header !== "string") continue;
    const parts = header.split(";");
    const pair = parts[0]?.trim() ?? "";
    const eq = pair.indexOf("=");
    if (eq <= 0) continue;
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    if (!name || COOKIE_CTL_RE.test(name) || COOKIE_CTL_RE.test(value)) continue;
    let domain = reqHost;
    let path = defaultCookiePath(originUrl.pathname || "/");
    let secure = false;
    let httpOnly = false;
    let expires: number | undefined;
    let domainInvalid = false;
    for (let i = 1; i < parts.length; i++) {
      const seg = parts[i]?.trim() ?? "";
      if (!seg) continue;
      const idx = seg.indexOf("=");
      const attr = (idx === -1 ? seg : seg.slice(0, idx)).trim().toLowerCase();
      const val = idx === -1 ? "" : seg.slice(idx + 1).trim();
      if (attr === "secure") secure = true;
      else if (attr === "httponly") httpOnly = true;
      else if (attr === "path" && val.startsWith("/")) path = val;
      else if (attr === "domain" && val) {
        const cand = val.toLowerCase().replace(/^\.+/, "").replace(/\.+$/, "");
        if (!cand || !cookieMatchesHost(reqHost, `.${cand}`)) {
          domainInvalid = true;
          break;
        }
        domain = `.${cand}`;
      } else if (attr === "max-age" && /^-?\d+$/.test(val)) {
        const secs = Number.parseInt(val, 10);
        expires = secs <= 0 ? 1 : Math.floor(nowMs / 1000) + secs;
      } else if (attr === "expires" && expires === undefined) {
        const ms = Date.parse(val);
        if (Number.isFinite(ms)) expires = Math.max(1, Math.floor(ms / 1000));
      }
    }
    if (domainInvalid) continue;
    out.push({ name, value, domain, path, secure, httpOnly, ...(expires !== undefined ? { expires } : {}) });
  }
  return out;
}

export interface RawHttpResponse {
  status: number;
  rawHeaders: http.IncomingHttpHeaders;
  body: Buffer;
}

export function collectHttpResponse(
  req: http.ClientRequest,
  res: http.IncomingMessage,
  maxBytes: number,
  safeUrl: string,
  failReq: (e: Error) => void,
  succeed: (r: RawHttpResponse) => void,
): void {
  const chunks: Buffer[] = [];
  let received = 0;
  const tooLarge = () => {
    req.destroy();
    failReq(
      new FetchPolicyError("response_too_large", `Response exceeded ${maxBytes} bytes`, {
        url: safeUrl,
      }),
    );
  };
  const cl = Number(res.headers["content-length"]);
  if (Number.isFinite(cl) && cl > maxBytes) {
    tooLarge();
    return;
  }
  res.on("data", (chunk: Buffer) => {
    received += chunk.length;
    if (received > maxBytes) tooLarge();
    else chunks.push(chunk);
  });
  res.on("error", (e) =>
    failReq(new FetchPolicyError("fetch_failed", e.message, { url: safeUrl, cause: e })),
  );
  res.on("end", () => {
    succeed({ status: res.statusCode ?? 0, rawHeaders: res.headers, body: Buffer.concat(chunks) });
  });
}

export function pinnedHttpRequest(
  url: URL,
  pin: { ip: string; family: 4 | 6 },
  method: string,
  headers: Record<string, string>,
  body: string | Uint8Array | undefined,
  maxBytes: number,
  signal: AbortSignal,
  ca?: readonly string[],
): Promise<RawHttpResponse> {
  const safeUrl = redactUrl(url.toString());
  const secure = url.protocol === "https:";
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(
        new FetchPolicyError("fetch_failed", `Fetch aborted for ${safeUrl}`, {
          url: safeUrl,
          retryable: true,
        }),
      );
      return;
    }
    let settled = false;
    const failReq = (e: Error) => {
      if (settled) return;
      settled = true;
      reject(e);
    };
    const succeed = (r: RawHttpResponse) => {
      if (settled) return;
      settled = true;
      resolve(r);
    };
    const req = (secure ? https : http).request(
      url,
      {
        method,
        headers,
        agent: false,
        lookup: (_h, opts, cb) =>
          process.nextTick(() =>
            opts.all ? cb(null, [{ address: pin.ip, family: pin.family }]) : cb(null, pin.ip, pin.family),
          ),
        ...(secure && isIP(url.hostname) === 0 ? { servername: url.hostname } : {}),
        ...(secure && ca ? { ca: [...ca] } : {}),
      },
      (res) => collectHttpResponse(req, res, maxBytes, safeUrl, failReq, succeed),
    );
    const onAbort = () => {
      req.destroy();
      failReq(
        new FetchPolicyError("fetch_failed", `Fetch timed out or aborted for ${safeUrl}`, {
          url: safeUrl,
          retryable: true,
        }),
      );
    };
    signal.addEventListener("abort", onAbort, { once: true });
    req.on("close", () => signal.removeEventListener("abort", onAbort));
    req.on("error", (e) =>
      failReq(new FetchPolicyError("fetch_failed", e.message, { url: safeUrl, retryable: true, cause: e })),
    );
    req.end(body);
  });
}

export function decodeAndFormatBody(
  raw: Buffer,
  encRaw: string,
  ct: string,
  format: FetchOutputFormat,
  maxBytes: number,
  safeUrl: string,
  status: number,
): { bytes: number; content: string; title?: string; json?: unknown } {
  const enc = encRaw.trim().toLowerCase();
  let buf = raw;
  if (enc && enc !== "identity") {
    try {
      const o = { maxOutputLength: maxBytes };
      if (enc === "gzip") buf = gunzipSync(raw, o);
      else if (enc === "deflate") buf = inflateSync(raw, o);
      else if (enc === "br") buf = brotliDecompressSync(raw, o);
    } catch (e) {
      const code =
        (e as NodeJS.ErrnoException)?.code === "ERR_BUFFER_TOO_LARGE" ? "response_too_large" : "fetch_failed";
      throw new FetchPolicyError(
        code,
        `Failed to decode ${enc} response: ${e instanceof Error ? e.message : String(e)}`,
        { url: safeUrl },
      );
    }
  }
  const text = buf.toString("utf8");
  if (format === "json") {
    try {
      const json: unknown = JSON.parse(text);
      return { bytes: buf.byteLength, content: JSON.stringify(json, null, 2), json };
    } catch (e) {
      throw new FetchPolicyError(
        "fetch_failed",
        `Response is not valid JSON: ${e instanceof Error ? e.message : String(e)}`,
        { url: safeUrl, status },
      );
    }
  }
  const ctLow = ct.toLowerCase();
  if (ctLow.includes("text/plain") || ctLow.includes("text/markdown") || ctLow.includes("application/json")) {
    return { bytes: buf.byteLength, content: text };
  }
  const doc = extractHtmlDocument(text);
  const content = format === "html" ? text : format === "markdown" ? doc.markdown : doc.text;
  return { bytes: buf.byteLength, content, ...(doc.title ? { title: doc.title } : {}) };
}
