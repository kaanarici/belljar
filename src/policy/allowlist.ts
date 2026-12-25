// SPDX-License-Identifier: Apache-2.0
// The sites a room may reach. "https://shop.example" allows only that origin, "shop.example" the host on http and
// https, "*.shop.example" the host and all its subdomains, and "*" every public site.
import { isLoopbackHost } from "./ip.ts";

interface Site {
  readonly host: string;
  readonly isWild: boolean;
  /** Undefined allows both default ports, 80 and 443. */
  readonly port?: number;
}

export const portOf = (url: URL) => Number(url.port) || (url.protocol === "https:" ? 443 : 80);
/** Normalizes a host: lowercase, without the brackets of IPv6 and without a trailing dot. */
export const hostName = (host: string) =>
  host
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "");

const EVERY = "*";
/** The reason given when a site is not on the list. Callers compare with it, to explain how to add the site. */
export const NOT_ALLOWED = "not a site of this room";

function parseSite(entry: string): Site {
  if (entry === EVERY) return { host: EVERY, isWild: true };
  const isOrigin = /^https?:\/\//.test(entry);
  const url = URL.parse(isOrigin ? entry : `http://${entry.replace(/^\*\./, "")}`);
  // "https://*" would otherwise look like EVERY, and allow more than it says.
  if (!url?.hostname || url.hostname.includes(EVERY) || !/^\/?$/.test(url.pathname))
    throw new Error(`Not a site: ${entry}`);
  return {
    host: hostName(url.hostname),
    isWild: entry.startsWith("*."),
    port: isOrigin || url.port ? portOf(url) : undefined,
  };
}

export class Allowlist {
  readonly #sites: readonly Site[];

  constructor(entries: readonly string[]) {
    this.#sites = entries.map(parseSite);
  }

  allows(rawHost: string, port: number): boolean {
    const host = hostName(rawHost);
    if (this.#sites.some((site) => site.host === EVERY) && !isLoopbackHost(host)) return true;
    return this.#sites.some(
      (site) =>
        (site.port === undefined ? port === 80 || port === 443 : port === site.port) &&
        (host === site.host || (site.isWild && host.endsWith(`.${site.host}`))),
    );
  }
  /** Whether this exact host is listed, and not only matched by a wildcard. */
  listsHost(host: string): boolean {
    return this.#sites.some((site) => !site.isWild && site.host === hostName(host));
  }
  allowsUrl(url: URL): boolean {
    return /^https?:$/.test(url.protocol) && this.allows(url.hostname, portOf(url));
  }
}
