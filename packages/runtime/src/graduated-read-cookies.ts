// SPDX-License-Identifier: Apache-2.0
import { isIP } from "node:net";
import type { GraduatedReadAuthBinding, SessionCookieState } from "@belljar/contracts";

const PROFILE_ID_RE = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,128}$/;
const COOKIE_NAME_BAD_RE = /[\s=;]/;
const DOMAIN_BAD_RE = /[\s/?#@\0]/;
const MAX_COOKIE_ORIGINS = 64;

function hasCookieCtl(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function normalizeHost(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");
}

function isIpHost(host: string): boolean {
  return isIP(host) !== 0 || host.includes(":");
}

function cookieMatchesHost(reqHost: string, rawDomain: string): boolean {
  const trimmed = normalizeHost(rawDomain);
  if (!trimmed || trimmed.includes("..") || DOMAIN_BAD_RE.test(trimmed)) return false;
  const dom = trimmed.startsWith(".") ? trimmed.slice(1) : trimmed;
  if (!dom) return false;
  if (isIpHost(reqHost) || isIpHost(dom)) return reqHost === dom;
  return reqHost === dom || reqHost.endsWith(`.${dom}`);
}

function cookieMatchesPath(reqPath: string, rawPath: string): boolean {
  const cookiePath = rawPath || "/";
  return (
    reqPath === cookiePath ||
    (reqPath.startsWith(cookiePath) && (cookiePath.endsWith("/") || reqPath[cookiePath.length] === "/"))
  );
}

function isSafeCookie(cookie: SessionCookieState): boolean {
  return (
    Boolean(cookie.name) &&
    !hasCookieCtl(cookie.name) &&
    !hasCookieCtl(cookie.value) &&
    !COOKIE_NAME_BAD_RE.test(cookie.name) &&
    !cookie.value.includes(";")
  );
}

/**
 * Builds an RFC 6265 `Cookie` header for `url`, enforcing expiry, `Secure` on HTTPS only,
 * domain/IP suffix boundaries (since `SessionCookieState` has no `hostOnly` flag), path boundaries,
 * and control/delimiter rejection.
 */
export function buildGraduatedReadCookieHeader(
  cookies: readonly SessionCookieState[],
  url: URL,
  nowSec = Date.now() / 1000,
): string | undefined {
  const reqHost = normalizeHost(url.hostname);
  if (!reqHost) return undefined;
  const reqPath = url.pathname || "/";
  const isHttps = url.protocol === "https:";
  const matched: SessionCookieState[] = [];
  for (const cookie of cookies) {
    if (!isSafeCookie(cookie)) continue;
    if (
      cookie.expires !== undefined &&
      (Number.isNaN(cookie.expires) || (cookie.expires > 0 && cookie.expires <= nowSec))
    ) {
      continue;
    }
    if (cookie.secure === true && !isHttps) continue;
    if (!cookieMatchesHost(reqHost, cookie.domain)) continue;
    if (!cookieMatchesPath(reqPath, cookie.path)) continue;
    matched.push(cookie);
  }
  if (matched.length === 0) return undefined;
  matched.sort((a, b) => (b.path || "/").length - (a.path || "/").length || a.name.localeCompare(b.name));
  return matched.map((c) => `${c.name}=${c.value}`).join("; ");
}

/** Validates and normalizes `policy.auth`, requiring every cookie origin to be in `allowSet`. */
export function normalizeGraduatedReadAuth(
  auth: GraduatedReadAuthBinding | undefined,
  allowSet: ReadonlySet<string>,
  exactOrigins: (list: readonly string[] | undefined) => string[] | string,
): GraduatedReadAuthBinding | undefined | string {
  if (auth === undefined) return undefined;
  if (typeof auth !== "object" || auth === null) return "auth must be an object";
  if (typeof auth.profileId !== "string" || !PROFILE_ID_RE.test(auth.profileId)) {
    return "auth.profileId must be 1..128 safe characters";
  }
  if (!Array.isArray(auth.cookieOrigins)) return "auth.cookieOrigins must be an array";
  const cookieOrigins = exactOrigins(auth.cookieOrigins);
  if (typeof cookieOrigins === "string") return cookieOrigins;
  if (cookieOrigins.length === 0) return "auth.cookieOrigins must not be empty";
  if (cookieOrigins.length > MAX_COOKIE_ORIGINS) {
    return `auth.cookieOrigins must have at most ${MAX_COOKIE_ORIGINS} origins`;
  }
  const outside = cookieOrigins.find((origin) => !allowSet.has(origin));
  if (outside !== undefined) return `auth.cookieOrigins entry ${outside} is not allowlisted`;
  return { profileId: auth.profileId, cookieOrigins };
}
