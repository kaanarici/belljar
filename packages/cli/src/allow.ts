// SPDX-License-Identifier: Apache-2.0
// `--allow`: which sites a session may reach.
import { type EgressPolicy, isLoopbackHost, type RegisterLeaseSecretRequest } from "@belljar/contracts";
import { badRequest, CliError } from "./command.ts";

export interface AllowRules {
  /** What the list is called where it was given. */
  readonly name?: string;
  readonly isRequired?: boolean;
  readonly isLoopbackAllowed?: boolean;
  /** How to allow it. */
  readonly loopbackHint?: string;
  /** The most it may allow, and what it is when left out. */
  readonly ceiling?: readonly string[];
}

/** This machine: `localhost`, names under it, and loopback addresses. */
export const isLoopbackName = (hostname: string) =>
  /\.localhost\.?$/i.test(hostname) || isLoopbackHost(hostname);
const isLoopback = (origin: string) => isLoopbackName(URL.parse(origin)?.hostname ?? "");

/** `"*"`, or an http(s) origin; undefined when it is neither. */
export function originOf(raw: string): string | undefined {
  const entry = raw.trim();
  const url = URL.parse(entry);
  if (entry === "*") return entry;
  return url && /^https?:$/.test(url.protocol) && url.hostname ? url.origin.toLowerCase() : undefined;
}

export function parseAllow(
  given: readonly string[],
  {
    name = "--allow",
    isRequired,
    isLoopbackAllowed,
    loopbackHint = "add --allow-loopback-egress",
    ceiling = [],
  }: AllowRules = {},
): string[] {
  const originsIn = (entries: readonly string[], what: string) =>
    entries.map((raw) => {
      const origin = originOf(raw);
      if (origin) return origin;
      const why = `${JSON.stringify(raw.trim())} (expected an http(s) origin or "*")`;
      throw new CliError("invalid_allow", `Invalid ${what}: ${why}`);
    });
  const most = originsIn(ceiling, `${name} ceiling`);
  const wanted = given.length ? originsIn(given, name) : most;
  if (isRequired && !wanted.length)
    throw new CliError(
      "allow_required",
      `${name} must list at least one origin (or "*" for the public internet); egress is deny-by-default`,
    );
  const outside = most.length ? wanted.filter((origin) => !covers(most, origin)) : [];
  if (outside.length)
    throw new CliError(
      "allow_outside_ceiling",
      `${name} entries ${outside.join(", ")} exceed the operator --allow ceiling (${most.join(", ")})`,
    );
  const refused = isLoopbackAllowed ? undefined : wanted.find(isLoopback);
  if (refused) throw new CliError("loopback_refused", `Loopback origin ${refused} refused; ${loopbackHint}`);
  return [...new Set(wanted)];
}

/** A page as it was typed. Without its scheme it is no address, and nobody should have to guess that. */
export function pageUrl(raw: string): string {
  const url = URL.parse(raw);
  if (url?.hostname && /^https?:$/.test(url.protocol)) return raw;
  const isBare = /^[\w-]+(?:\.[\w-]+)*(?::\d+)?(?:[/?#].*)?$/.test(raw) && raw.includes(".");
  throw badRequest(
    `${JSON.stringify(raw)} is no web address${isBare ? `. Did you mean https://${raw}?` : ""}`,
  );
}

export const covers = (allow: readonly string[], origin: string) =>
  allow.includes(origin) || (allow.includes("*") && origin !== "*" && !isLoopback(origin));

/** The list as rules of a session. */
export const policyFor = (allow: readonly string[]): EgressPolicy => ({
  allowPublicInternet: allow.includes("*") || undefined,
  allowedOrigins: allow.filter((origin) => origin !== "*" && !isLoopback(origin)),
  allowLoopbackOrigins: allow.filter(isLoopback),
});

/** Whether a secret can be of use to a session that reaches these sites. */
export const isOfUse = (allow: readonly string[], { allowedOrigins }: RegisterLeaseSecretRequest) =>
  allowedOrigins.some((raw) => covers(allow, originOf(raw) ?? "*"));
