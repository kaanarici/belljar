// SPDX-License-Identifier: Apache-2.0
// A room as somebody asks a server for it. What is wrong is said in a sentence.
import type { RoomOptions } from "./room.ts";

/** What they may decide. The rest is the server's, such as where a film is kept. */
export type Asked = Pick<
  RoomOptions,
  "start" | "allow" | "secrets" | "login" | "proxy" | "readOnly" | "minutes" | "requests" | "idle" | "note"
> & {
  readonly film?: boolean;
  /** By its name on the server. */
  readonly extension?: string;
};

const isText = (value: unknown): value is string => typeof value === "string" && value !== "";
const isAddress = (value: unknown) => isText(value) && /^https?:\/\//.test(value) && URL.canParse(value);
const isSite = (value: unknown) => isText(value) && !/\s/.test(value);
const isCount = (value: unknown) => typeof value === "number" && value > 0;
const ADDRESS = "an address that begins with https:// or http://";
const FIELDS: Record<keyof Asked, readonly [isRight: (value: unknown) => boolean, is: string]> = {
  start: [isAddress, ADDRESS],
  allow: [(list) => Array.isArray(list) && list.every(isSite), 'a list such as ["https://cdn.example"]'],
  secrets: [Array.isArray, 'a list of {"name", "site", "value"}'],
  login: [isText, "a name"],
  extension: [isText, "the name of one that this server has"],
  proxy: [isText, "http://user:password@host:port"],
  readOnly: [(value) => typeof value === "boolean", "true or false"],
  film: [(value) => typeof value === "boolean", "true or false"],
  minutes: [isCount, "a number above 0"],
  requests: [(value) => isCount(value) && Number.isInteger(value), "a whole number above 0"],
  idle: [isCount, "a number of minutes above 0"],
  note: [isText, "some words"],
};

export function readAsked(asked: unknown): Asked {
  const names = Object.keys(FIELDS);
  if (!asked || typeof asked !== "object" || !("start" in asked))
    throw new Error(`Send {"start": "https://…"}, and as you need them: ${names.slice(1).join(", ")}`);
  for (const [name, value] of Object.entries(asked)) {
    if (!(name in FIELDS)) throw new Error(`A room has no "${name}". It has: ${names.join(", ")}`);
    const [isRight, is] = FIELDS[name as keyof Asked];
    if (!isRight(value)) throw new Error(`"${name}" has to be ${is}`);
  }
  const { secrets = [] } = asked as Asked;
  for (const secret of secrets) {
    const { name, site, value } = secret ?? {};
    if (!isText(name) || !/^\w+$/.test(name))
      throw new Error('Each of "secrets" needs a "name" of letters, digits and _');
    if (!isAddress(site)) throw new Error(`The "site" of ${name} has to be ${ADDRESS}`);
    if (!isText(value)) throw new Error(`The secret ${name} has no "value"`);
  }
  return { allow: [], ...(asked as Omit<Asked, "allow">) };
}
