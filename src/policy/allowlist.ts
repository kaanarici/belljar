// SPDX-License-Identifier: Apache-2.0
// Which sites a room reaches. "https://shop.example" is that origin, "shop.example" the site on http and https,
// "*.shop.example" everything under it too, "*" every public site.
import { isLoopbackHost } from "./ip.ts";

interface Site {
  readonly host: string;
  readonly isWild: boolean;
  /** None for both of the web's own. */
  readonly port?: number;
}

export const portOf = (url: URL) => Number(url.port) || (url.protocol === "https:" ? 443 : 80);
/** A host as one name: without the brackets of IPv6, capitals and the last dot. */
export const hostName = (host: string) =>
  host
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "");

const EVERY = "*";
/** Why a site is refused that is not on the list. Whoever hears it can be told how to add one. */
export const NOT_ALLOWED = "not a site of this room";

function parseSite(entry: string): Site {
  if (entry === EVERY) return { host: EVERY, isWild: true };
  const isOrigin = /^https?:\/\//.test(entry);
  const url = URL.parse(isOrigin ? entry : `http://${entry.replace(/^\*\./, "")}`);
  if (!url?.hostname || !/^\/?$/.test(url.pathname)) throw new Error(`Not a site: ${entry}`);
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
  /** Whether this host itself is listed, and not only covered by a pattern. */
  listsHost(host: string): boolean {
    return this.#sites.some((site) => !site.isWild && site.host === hostName(host));
  }
  allowsUrl(url: URL): boolean {
    return /^https?:$/.test(url.protocol) && this.allows(url.hostname, portOf(url));
  }
}
