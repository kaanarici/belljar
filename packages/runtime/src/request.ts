// SPDX-License-Identifier: Apache-2.0
// Plain HTTP from this host, redirects included, held to the rules a browser session is held to.
import {
  type EgressMeteringStats,
  type EgressPolicy,
  EgressRefusedError,
  type SessionCookieState,
} from "@belljar/contracts";
import {
  Egress,
  type EgressOptions,
  type EgressReply,
  EgressStop,
  parseTargetUrl,
  redactUrl,
} from "@belljar/engine";
import { leavesSite } from "@belljar/engine/internal";

/** The only headers of the caller's that follow a redirect to another site: any other may carry a credential. */
const CROSS_SITE_SAFE = new Set(["accept", "accept-language", "accept-encoding", "user-agent"]);
const BODY_HEADERS = new Set(["content-type", "content-length"]);

export interface RequestOptions extends EgressOptions {
  readonly policy: EgressPolicy;
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string | Uint8Array;
  /** Of the answer; a larger one fails. */
  readonly maxBytes: number;
  readonly maxRedirects?: number;
  /** For the whole request, redirects included. */
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  /** The `Cookie` header for each site on the way, on top of the cookies that redirects set. */
  readonly cookiesFor?: (url: URL) => string | undefined;
}

export interface Reply extends EgressReply {
  readonly url: string;
  readonly redirectCount: number;
  readonly usage: EgressMeteringStats;
}

/** Throws an `EgressStop` when it was refused or lost on the way, and the signal's reason when stopped. */
export async function request(url: string, options: RequestOptions): Promise<Reply> {
  const egress = new Egress(options);
  // Each hop is asked for on its own, and checked as the first one is.
  egress.bind("request", 1, { ...options.policy, followOffsiteRedirects: true });
  const deadline = AbortSignal.timeout(options.timeoutMs);
  const signal = AbortSignal.any([deadline, ...(options.signal ? [options.signal] : [])]);
  const stopped = Promise.withResolvers<never>();
  const stop = () => {
    stopped.reject(signal.reason);
    egress.revoke();
  };
  signal.addEventListener("abort", stop, { once: true });
  if (signal.aborted) stop();
  try {
    return await Promise.race([stopped.promise, follow(egress, url, options)]);
  } finally {
    signal.removeEventListener("abort", stop);
    egress.revoke();
  }
}

/** `a=1; b=2`, by name. */
const byName = (cookies = "") =>
  cookies
    .split("; ")
    .filter(Boolean)
    .map((cookie) => [cookie.split("=", 1)[0], cookie] as const);

async function follow(
  egress: Egress,
  rawUrl: string,
  { method = "GET", body, maxBytes, maxRedirects = 5, cookiesFor, ...options }: RequestOptions,
): Promise<Reply> {
  let headers = Object.fromEntries(
    Object.entries(options.headers ?? {}).map(([name, value]) => [name.toLowerCase(), value]),
  );
  const keepHeaders = (isKept: (name: string) => boolean) => {
    headers = Object.fromEntries(Object.entries(headers).filter(([name]) => isKept(name)));
  };
  /** Set by redirects, by site. */
  const jar = new Map<string, string>();
  let href = rawUrl;
  for (let redirectCount = 0; ; redirectCount++) {
    const url = URL.parse(href);
    if (!url || url.username || url.password) throw new EgressStop("invalid_url", 400);
    const { origin } = url;
    const cookies = new Map([headers.cookie, cookiesFor?.(url), jar.get(origin)].flatMap(byName));
    const cookie = [...cookies.values()].join("; ");
    const sent = { method, body, maxBytes, headers: { ...headers, ...(cookie ? { cookie } : {}) } };
    const reply = await egress.request(href, sent).catch((error: unknown) => {
      const isRefused = redirectCount > 0 && error instanceof EgressStop && error.status < 413;
      throw isRefused ? new EgressStop(`redirect_${error.reason}`) : error;
    });
    const { status, headers: answered } = reply;
    if (status < 300 || status >= 400 || !answered.location)
      return { ...reply, url: href, redirectCount, usage: egress.getMeteringStats() };
    if (redirectCount >= maxRedirects) throw new EgressStop("max_redirects_exceeded");
    const set = (answered["set-cookie"] ?? []).map((line) => (line.split(";", 1)[0] ?? "").trim());
    jar.set(origin, [...new Map([jar.get(origin), ...set].flatMap(byName)).values()].join("; "));
    // Fetch spec: 303 makes any method but GET and HEAD a GET without a body; 301 and 302 only do so to POST.
    if (status === 303 ? !["GET", "HEAD"].includes(method) : status < 303 && method === "POST") {
      method = "GET";
      body = undefined;
      keepHeaders((name) => !BODY_HEADERS.has(name));
    }
    const from = parseTargetUrl(href);
    href = URL.parse(answered.location, href)?.href ?? "";
    const to = parseTargetUrl(href);
    if (options.policy.followOffsiteRedirects === false && from && to && leavesSite(from, to))
      throw new EgressStop("offsite_redirect_blocked");
    if (to?.origin !== origin)
      keepHeaders((name) => CROSS_SITE_SAFE.has(name) || (body !== undefined && BODY_HEADERS.has(name)));
  }
}

/** A refusal in the form sessions use; anything else as it is. */
export function asRefusal(url: string, error: unknown): unknown {
  if (!(error instanceof EgressStop) || error.status !== 403) return error;
  return new EgressRefusedError(redactUrl(url), error.reason);
}

/** The `Cookie` header a browser with these cookies sends (RFC 6265). */
export function cookieHeaderFor(
  cookies: readonly SessionCookieState[],
  { hostname, pathname, protocol }: URL,
): string | undefined {
  const isSent = ({ name, value, domain, path = "/", secure, expires = 0 }: SessionCookieState) =>
    /^[^\r\n\0;]+$/.test(`${name}${value}`) &&
    (expires <= 0 || expires > Date.now() / 1000) &&
    (!secure || protocol === "https:") &&
    (domain.startsWith(".") ? `.${hostname}`.endsWith(domain) : hostname === domain) &&
    (path.endsWith("/") ? pathname.startsWith(path) : `${pathname}/`.startsWith(`${path}/`));
  const sent = cookies.filter(isSent).sort((a, b) => (b.path ?? "/").length - (a.path ?? "/").length);
  return sent.map(({ name, value }) => `${name}=${value}`).join("; ") || undefined;
}
