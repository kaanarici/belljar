// SPDX-License-Identifier: Apache-2.0
// Which sites a room reaches. "https://shop.example" is that origin, "shop.example" the site on http and https,
// "*.shop.example" everything under it too, "*" every public site.
import dns from "node:dns/promises";
import { ipBytes, isLoopbackHost, isLoopbackIp, isPrivateOrReservedIp } from "./ip.ts";

interface Site {
  readonly host: string;
  readonly isWild: boolean;
  /** None for both of the web's own. */
  readonly port?: number;
}

const portOf = (url: URL) => Number(url.port) || (/^(?:https|wss):$/.test(url.protocol) ? 443 : 80);
const nameOf = (host: string) =>
  host
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "");

/** Where a connection for this address goes. */
export const placeOf = (url: URL) => `${nameOf(url.hostname)}:${portOf(url)}`;

const EVERY = "*";

function parseSite(entry: string): Site {
  if (entry === EVERY) return { host: EVERY, isWild: true };
  const isOrigin = /^https?:\/\//.test(entry);
  const url = URL.parse(isOrigin ? entry : `http://${entry.replace(/^\*\./, "")}`);
  if (!url?.hostname || !/^\/?$/.test(url.pathname)) throw new Error(`Not a site: ${entry}`);
  return {
    host: nameOf(url.hostname),
    isWild: entry.startsWith("*."),
    port: isOrigin || url.port ? portOf(url) : undefined,
  };
}

export class Sites {
  readonly #sites: readonly Site[];

  constructor(
    entries: readonly string[],
    private readonly mayBePrivate: boolean,
  ) {
    this.#sites = entries.map(parseSite);
  }

  allows(rawHost: string, port: number): boolean {
    const host = nameOf(rawHost);
    if (this.#sites.some((site) => site.host === EVERY) && !isLoopbackHost(host)) return true;
    return this.#sites.some(
      (site) =>
        (site.port === undefined ? port === 80 || port === 443 : port === site.port) &&
        (host === site.host || (site.isWild && host.endsWith(`.${site.host}`))),
    );
  }
  allowsUrl(url: URL): boolean {
    return /^https?:$/.test(url.protocol) && this.allows(url.hostname, portOf(url));
  }

  addressOfUrl(url: URL): Promise<string> {
    return this.addressOf(url.hostname, portOf(url));
  }
  /** The one address to dial. This computer and its network are reached by an address that is itself a site of the
   * room, and only if the room may: a name that merely leads there is refused. */
  async addressOf(rawHost: string, port: number): Promise<string> {
    const host = nameOf(rawHost);
    if (!this.allows(host, port)) throw new Error(`${host}:${port} is not a site of this room`);
    if (isLoopbackHost(host)) {
      if (!this.mayBePrivate)
        throw new Error(`${host} is this computer. A server started with --private lets rooms reach it`);
      return ipBytes(host) ? host : "127.0.0.1";
    }
    const found = await dns.lookup(host, { all: true, verbatim: true }).catch(({ code }) => {
      throw new Error(`${host} was not found by DNS (${code})`);
    });
    const isListed = (address: string) =>
      this.mayBePrivate && this.#sites.some((site) => site.host === address);
    for (const { address } of found)
      if ((isPrivateOrReservedIp(address) || isLoopbackIp(address)) && !isListed(address))
        throw new Error(`${host} ${address === host ? "is" : `leads to ${address},`} inside this network`);
    const [first] = found;
    if (!first) throw new Error(`${host} has no address`);
    return first.address;
  }
}
