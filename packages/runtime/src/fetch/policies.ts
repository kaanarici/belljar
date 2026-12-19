// SPDX-License-Identifier: Apache-2.0
import { isIP } from "node:net";
import { isLoopbackIp, isPrivateOrReservedIp } from "@belljar/engine";
import { parseIpv6Bytes } from "@belljar/engine/internal";

export const NAVIGATION_BLOCK_CATEGORIES = ["trackers", "social", "file_shares"] as const;
export type NavigationBlockCategory = (typeof NAVIGATION_BLOCK_CATEGORIES)[number];

const words = (raw: string): readonly string[] => raw.trim().split(/\s+/);

export const BUILT_IN_BLOCK_LISTS: Readonly<Record<NavigationBlockCategory, readonly string[]>> = {
  trackers: words(
    "adnxs.com adservice.google.com adsrvr.org amplitude.com casalemedia.com clarity.ms connect.facebook.net " +
      "criteo.com demdex.net doubleclick.net facebook.net fullstory.com google-analytics.com googleadservices.com " +
      "googlesyndication.com googletagmanager.com hotjar.com mixpanel.com newrelic.com nr-data.net omtrdc.net " +
      "openx.net outbrain.com pubmatic.com quantserve.com rubiconproject.com scorecardresearch.com segment.com " +
      "segment.io taboola.com",
  ),
  social: words(
    "bsky.app discord.com discord.gg facebook.com fb.com instagram.com linkedin.com mastodon.social " +
      "pinterest.com redd.it reddit.com snapchat.com t.co t.me telegram.org threads.net tiktok.com tumblr.com " +
      "twitter.com vk.com weibo.com whatsapp.com x.com youtu.be youtube.com",
  ),
  file_shares: words(
    "1drv.ms anonfiles.com box.com docs.google.com drive.google.com dropbox.com dropboxusercontent.com " +
      "file.io gist.github.com gofile.io icloud.com mediafire.com mega.io mega.nz onedrive.live.com " +
      "pastebin.com sendspace.com sharepoint.com transfer.sh wetransfer.com zippyshare.com",
  ),
};

export interface NavigationPolicy {
  readonly name: string;
  readonly allowedOrigins?: readonly string[];
  readonly allowLoopbackOrigins?: readonly string[];
  readonly blockedHosts?: readonly string[];
  readonly blockedPatterns?: readonly string[];
  readonly categories?: readonly NavigationBlockCategory[];
  readonly readOnly?: boolean;
}

export interface ResolvedNavigationPolicy extends Required<NavigationPolicy> {
  readonly effectiveBlockedHosts: readonly string[];
}

export type NavigationPolicyDecision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: string; readonly matchedRule?: string };

export const BUILTIN_NAVIGATION_POLICIES: readonly NavigationPolicy[] = [
  { name: "corp-safe", categories: ["trackers", "social", "file_shares"] },
  { name: "strict-read-only", categories: ["trackers", "social", "file_shares"], readOnly: true },
  { name: "no-trackers", categories: ["trackers"] },
  { name: "no-social", categories: ["social"] },
  { name: "no-file-shares", categories: ["file_shares"] },
];

const CATEGORY_SET = new Set<string>(NAVIGATION_BLOCK_CATEGORIES);
const dedupe = (items: readonly string[]): string[] => [...new Set(items)].sort();
const cleanRule = (raw: string): string =>
  raw.trim().toLowerCase().replace(/^\*\./, "").replace(/^\./, "").replace(/\.+$/, "");

export const normalizeHostname = (raw: string): string =>
  raw
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");

export const isLoopbackHostOrIp = (host: string): boolean =>
  host === "localhost" || host.endsWith(".localhost") || isLoopbackIp(host);

export const isPrivateIpLiteral = (host: string): boolean =>
  (isIP(host) !== 0 || parseIpv6Bytes(host) !== null) && isPrivateOrReservedIp(host);

export function canonicalOrigin(url: URL): string {
  const host = normalizeHostname(url.hostname);
  const authority = host.includes(":") ? `[${host}]` : host;
  const defPort = url.protocol === "https:" ? "443" : "80";
  return `${url.protocol}//${authority}${url.port && url.port !== defPort ? `:${url.port}` : ""}`;
}

function normalizeOriginEntry(raw: string, loopbackOnly: boolean): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new TypeError("Origin allowlist entry must not be empty");
  if (trimmed === "*") {
    if (loopbackOnly) throw new TypeError("Wildcard '*' is not allowed in allowLoopbackOrigins");
    return "*";
  }
  const parsed = URL.parse(trimmed);
  if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) {
    throw new TypeError(`Invalid origin entry: ${JSON.stringify(raw)}`);
  }
  if (parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash) {
    throw new TypeError(`Origin entry must be scheme://host[:port] only: ${JSON.stringify(raw)}`);
  }
  if (loopbackOnly && !isLoopbackHostOrIp(normalizeHostname(parsed.hostname))) {
    throw new TypeError(`allowLoopbackOrigins entry is not loopback: ${JSON.stringify(raw)}`);
  }
  return canonicalOrigin(parsed);
}

function normalizeHostRule(raw: string): string {
  const cleaned = cleanRule(raw);
  if (!cleaned || cleaned.includes("..") || /\s/.test(cleaned)) {
    throw new TypeError(`Invalid host rule: ${JSON.stringify(raw)}`);
  }
  return cleaned;
}

/** Exact dot-boundary domain match (`evil-example.com` never matches `example.com`). */
export function hostMatchesDomain(hostname: string, rule: string): boolean {
  const host = normalizeHostname(hostname);
  const norm = cleanRule(rule);
  return Boolean(host && norm) && (norm === "*" || host === norm || host.endsWith(`.${norm}`));
}

/** Linear-time wildcard matcher (`*` and `?`) immune to regex backtracking. */
function globMatch(text: string, pattern: string): boolean {
  let [ti, pi, star, mark] = [0, 0, -1, 0];
  while (ti < text.length) {
    if (pattern[pi] === "?" || pattern[pi] === text[ti]) {
      ti += 1;
      pi += 1;
    } else if (pattern[pi] === "*") {
      star = pi++;
      mark = ti;
    } else if (star !== -1) {
      pi = star + 1;
      ti = ++mark;
    } else return false;
  }
  while (pattern[pi] === "*") pi += 1;
  return pi === pattern.length;
}

function decodeEscapes(run: string): string {
  try {
    return decodeURIComponent(run);
  } catch {
    // Not valid UTF-8: decode each byte on its own so a malformed escape can never hide a match.
    return run.replace(/%([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
  }
}

function removeDotSegments(path: string): string {
  const out: string[] = [];
  const segments = path.split("/").slice(1);
  for (const seg of segments) {
    if (seg === "..") out.pop();
    else if (seg !== ".") out.push(seg);
  }
  const last = segments.at(-1);
  return `/${out.join("/")}${(last === "." || last === "..") && out.length > 0 ? "/" : ""}`;
}

/**
 * Every reading of a path a server might route on, lower-cased: as sent, percent-decoded (to a fixed point,
 * `%2F` and `%5C` included, slashes collapsed), and decoded with dot segments resolved. So `/%61dmin`,
 * `/Admin`, `//admin` and `/admin%2F..` all meet a `/admin` rule.
 */
function pathReadings(pathname: string): string[] {
  let decoded = pathname;
  for (let round = 0; round < 4; round++) {
    const next = decoded.replace(/(?:%[0-9a-f]{2})+/gi, decodeEscapes);
    if (next === decoded) break;
    decoded = next;
  }
  decoded = decoded.replace(/\\/g, "/").replace(/\/{2,}/g, "/");
  return dedupe([pathname, decoded, removeDotSegments(decoded)].map((p) => p.toLowerCase()));
}

function matchesBlockedPattern(url: URL, host: string, rawPattern: string): boolean {
  const p = rawPattern.trim().toLowerCase();
  if (!p) return false;
  if (!p.includes("/")) {
    const tail = p.startsWith("*.") ? p.slice(2) : p;
    return !tail.includes("*") && !tail.includes("?") ? hostMatchesDomain(host, p) : globMatch(host, p);
  }
  const search = url.search.toLowerCase();
  return pathReadings(url.pathname).some((path) => {
    const pq = `${path}${search}`;
    if (p.startsWith("/")) {
      if (p.includes("*") || p.includes("?")) return globMatch(pq, p);
      return p.endsWith("/") ? pq.startsWith(p) : pq === p || pq.startsWith(`${p}/`);
    }
    if (p.includes("://")) return globMatch(`${canonicalOrigin(url)}${pq}`.toLowerCase(), p);
    return globMatch(`${host}${pq}`.toLowerCase(), p);
  });
}

const merge = (
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
  fn: (s: string) => string,
) => dedupe([...(a ?? []), ...(b ?? [])].map(fn).filter(Boolean));

export function resolveNavigationPolicy(
  p: NavigationPolicy,
  o?: Partial<Omit<NavigationPolicy, "name">>,
): ResolvedNavigationPolicy {
  const name = p.name.trim();
  if (!name) throw new TypeError("NavigationPolicy.name must not be empty");
  const allowedOrigins = merge(p.allowedOrigins, o?.allowedOrigins, (x) => normalizeOriginEntry(x, false));
  const allowLoopbackOrigins = merge(p.allowLoopbackOrigins, o?.allowLoopbackOrigins, (x) =>
    normalizeOriginEntry(x, true),
  );
  const blockedHosts = merge(p.blockedHosts, o?.blockedHosts, normalizeHostRule);
  const blockedPatterns = merge(p.blockedPatterns, o?.blockedPatterns, (x) => x.trim());
  const categories = dedupe([...(p.categories ?? []), ...(o?.categories ?? [])]).map((cat) => {
    if (!CATEGORY_SET.has(cat))
      throw new TypeError(`Unknown navigation block category: ${JSON.stringify(cat)}`);
    return cat as NavigationBlockCategory;
  });
  const effectiveBlockedHosts = dedupe([
    ...blockedHosts,
    ...categories.flatMap((c) => BUILT_IN_BLOCK_LISTS[c]),
  ]);
  const readOnly = Boolean(p.readOnly) || Boolean(o?.readOnly);
  return {
    name,
    allowedOrigins,
    allowLoopbackOrigins,
    blockedHosts,
    effectiveBlockedHosts,
    blockedPatterns,
    categories,
    readOnly,
  };
}

/** Evaluates a URL against a NavigationPolicy: deny rules always override allow rules. */
export function evaluateNavigationPolicy(
  rawUrl: string | URL,
  policy: NavigationPolicy | ResolvedNavigationPolicy,
): NavigationPolicyDecision {
  const parsed = rawUrl instanceof URL ? rawUrl : URL.parse(rawUrl);
  if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) {
    return { allowed: false, reason: "invalid_url" };
  }
  if (parsed.username || parsed.password)
    return { allowed: false, reason: "embedded_credentials_not_allowed" };
  const resolved = "effectiveBlockedHosts" in policy ? policy : resolveNavigationPolicy(policy);
  const [host, origin] = [normalizeHostname(parsed.hostname), canonicalOrigin(parsed)];
  for (const cat of resolved.categories) {
    const hit = BUILT_IN_BLOCK_LISTS[cat].find((d) => hostMatchesDomain(host, d));
    if (hit) return { allowed: false, reason: `blocked_category:${cat}`, matchedRule: `${cat}:${hit}` };
  }
  const hostHit = resolved.blockedHosts.find((b) => hostMatchesDomain(host, b));
  if (hostHit) return { allowed: false, reason: "blocked_host", matchedRule: hostHit };
  const patHit = resolved.blockedPatterns.find((p) => matchesBlockedPattern(parsed, host, p));
  if (patHit) return { allowed: false, reason: "blocked_pattern", matchedRule: patHit };
  if (resolved.allowLoopbackOrigins.includes(origin)) return { allowed: true };
  if (isLoopbackHostOrIp(host) || isPrivateIpLiteral(host)) return { allowed: false, reason: "ssrf_blocked" };
  return resolved.allowedOrigins.includes("*") || resolved.allowedOrigins.includes(origin)
    ? { allowed: true }
    : { allowed: false, reason: "origin_not_allowed" };
}

export class NavigationPolicyRegistry {
  readonly #policies = new Map<string, ResolvedNavigationPolicy>();
  constructor(initial: readonly NavigationPolicy[] = []) {
    for (const policy of initial) this.register(policy);
  }
  register(policy: NavigationPolicy): ResolvedNavigationPolicy {
    const resolved = resolveNavigationPolicy(policy);
    this.#policies.set(resolved.name, resolved);
    return resolved;
  }
  get(name: string): ResolvedNavigationPolicy | undefined {
    const found = this.#policies.get(name.trim());
    return found ? { ...found } : undefined;
  }
  has = (name: string): boolean => this.#policies.has(name.trim());
  delete = (name: string): boolean => this.#policies.delete(name.trim());
  list = (): ResolvedNavigationPolicy[] =>
    [...this.#policies.values()].sort((a, b) => a.name.localeCompare(b.name)).map((e) => ({ ...e }));
  resolve(
    nameOrPolicy: string | NavigationPolicy,
    overrides?: Partial<Omit<NavigationPolicy, "name">>,
  ): ResolvedNavigationPolicy {
    if (typeof nameOrPolicy !== "string") return resolveNavigationPolicy(nameOrPolicy, overrides);
    const stored = this.#policies.get(nameOrPolicy.trim());
    if (!stored) throw new RangeError(`Unknown navigation policy: ${JSON.stringify(nameOrPolicy)}`);
    return overrides ? resolveNavigationPolicy(stored, overrides) : { ...stored };
  }
}

export const createDefaultNavigationPolicyRegistry = (): NavigationPolicyRegistry =>
  new NavigationPolicyRegistry(BUILTIN_NAVIGATION_POLICIES);
