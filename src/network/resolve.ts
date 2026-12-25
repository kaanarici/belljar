// SPDX-License-Identifier: Apache-2.0
// Resolves a site to the addresses to connect to. A name must not lead into the network that the room runs in.
import dns from "node:dns/promises";
import { type Allowlist, hostName, NOT_ALLOWED } from "../policy/allowlist.ts";
import { ipBytes, isLoopbackHost, isLoopbackIp, isPrivateOrReservedIp } from "../policy/ip.ts";

export interface Reach {
  readonly allowlist: Allowlist;
  /** Whether a site may be this computer or in its network, provided that the address itself is listed. */
  readonly allowsPrivate: boolean;
}

/** An address that a room may connect to. Only `resolve` makes one, and the egress proxy connects to nothing else. */
export type AllowedAddress = string & { readonly isAllowed: true };

/** Returns the addresses to try, in this order. Throws an error with the reason if there are none. */
export async function resolve(
  rawHost: string,
  port: number,
  reach: Reach,
): Promise<readonly AllowedAddress[]> {
  const { allowlist, allowsPrivate } = reach;
  const host = hostName(rawHost);
  if (!allowlist.allows(host, port)) throw new Error(NOT_ALLOWED);
  if (isLoopbackHost(host)) {
    if (!allowsPrivate)
      throw new Error(`${host} is this computer. A server started with --private lets rooms reach it`);
    return (ipBytes(host) ? [host] : ["127.0.0.1", "::1"]) as AllowedAddress[];
  }
  const found = await dns.lookup(host, { all: true, verbatim: true }).catch(({ code }) => {
    throw new Error(`${host} was not found by DNS (${code})`);
  });
  for (const { address } of found) {
    const isPrivate = isPrivateOrReservedIp(address) || isLoopbackIp(address);
    if (isPrivate && !(allowsPrivate && allowlist.listsHost(address))) {
      const where = address === host ? "is" : `leads to ${address},`;
      const how = allowsPrivate
        ? `Allow ${address} too, to reach it`
        : "A server started with --private lets rooms reach it";
      throw new Error(`${host} ${where} inside this network. ${how}`);
    }
  }
  return found.map(({ address }) => address as AllowedAddress);
}
