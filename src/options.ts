// SPDX-License-Identifier: Apache-2.0
// The options for opening a room. Each has one entry here, which the command line, the MCP server and the HTTP server
// all read, so that they accept the same values and describe them in the same way.
import { type ParseArgsOptionDescriptor, parseArgs } from "node:util";
import type { Secret } from "./policy/secrets.ts";

export interface RoomRequest {
  /** The first page. */
  readonly start: string;
  /** Sites to allow in addition to that of `start`. */
  readonly allow?: readonly string[];
  readonly secrets?: readonly Secret[];
  /** The name of a saved login to start from and to save at the end. */
  readonly login?: string;
  readonly recording?: boolean;
  readonly minutes?: number;
  /** After how many minutes without use the room ends. */
  readonly idle?: number;
  readonly requests?: number;
  /** A proxy to reach the sites through: http://user:password@host:port. */
  readonly proxy?: string;
  /** The name of an extension that is installed on the server. */
  readonly extension?: string;
  /** Free text to recognize the room by. */
  readonly note?: string;
}

type Environment = Readonly<Record<string, string | undefined>>;
interface Option {
  readonly isRight: (value: unknown) => boolean;
  readonly expects: string;
  /** Options without a flag are for servers only, except `proxy`: the command line reads it from BELLJAR_PROXY. */
  readonly flag?: {
    readonly name: string;
    /** How the help text shows the flag's value; undefined for a flag that takes none. */
    readonly value?: string;
    readonly isRepeatable?: boolean;
    readonly about: string;
    /** Converts what was given, unless the text itself is the value. */
    readonly read?: (given: unknown, env: Environment) => unknown;
  };
}

const ADDRESS = "an address that begins with https:// or http://";
const isText = (value: unknown): value is string => typeof value === "string" && value !== "";
const isAddress = (value: unknown) => isText(value) && /^https?:\/\//i.test(value) && URL.canParse(value);
const isPositive = (value: unknown) => typeof value === "number" && value > 0;

/** Parses NAME@https://site, and takes the value from the environment variable NAME. */
function readSecret(text: string, env: Environment): Secret {
  const [, name = "", site = ""] = /^(\w+)@(https?:\/\/.+)$/.exec(text) ?? [];
  // The error does not repeat the text, because the user may have typed the password itself.
  if (!name)
    throw new Error(
      "--secret takes the name of a variable and an address with https:// or http://: PASSWORD@https://site",
    );
  const value = env[name];
  if (!value) throw new Error(`The variable ${name} is not set`);
  return { name, site: new URL(site).href, value };
}

/** How long a room stays open by default. */
export const DEFAULT_MINUTES = 60;

const OPTIONS: Record<keyof RoomRequest, Option> = {
  start: { isRight: isAddress, expects: ADDRESS },
  allow: {
    isRight: (list) => Array.isArray(list) && list.every((site) => isText(site) && !/\s/.test(site)),
    expects: 'a list such as ["https://cdn.example"]',
    flag: {
      name: "allow",
      value: "<site>",
      isRepeatable: true,
      about: `another site that the browser reaches: https://cdn.example or "*.example.com"; "*" is every public site`,
    },
  },
  secrets: {
    isRight: Array.isArray,
    expects: 'a list of {"name", "site", "value"}',
    flag: {
      name: "secret",
      value: "NAME@<site>",
      isRepeatable: true,
      about: `a password, key or token. Its value is taken from the variable NAME and goes to addresses that begin with <site>
only, into fields with such names. NAME@<site>#<field> names the field, if it is called something else. An
otpauth:// address in the variable gives one-time codes`,
      read: (texts, env) => (texts as string[]).map((text) => readSecret(text, env)),
    },
  },
  login: {
    isRight: isText,
    expects: "a name",
    flag: {
      name: "login",
      value: "<name>",
      about: "starts from the saved login of that name, if there is one, and saves it when the room ends",
    },
  },
  recording: {
    isRight: (value) => typeof value === "boolean",
    expects: "true or false",
    flag: { name: "recording", about: "keeps pictures of the browser, which recording/index.html plays" },
  },
  minutes: {
    isRight: isPositive,
    expects: "a number above 0",
    flag: {
      name: "minutes",
      value: String(DEFAULT_MINUTES),
      about: "after so many the room ends",
      read: Number,
    },
  },
  idle: {
    isRight: isPositive,
    expects: "a number of minutes above 0",
    flag: {
      name: "idle",
      value: "<minutes>",
      about: "it also ends after so many in which nobody used it",
      read: Number,
    },
  },
  requests: {
    isRight: (value) => isPositive(value) && Number.isInteger(value),
    expects: "a whole number above 0",
    flag: { name: "requests", value: "<number>", about: "after so many nothing more leaves", read: Number },
  },
  proxy: { isRight: isText, expects: "http://user:password@host:port" },
  extension: { isRight: isText, expects: "the name of one that this server has" },
  note: { isRight: isText, expects: "some words" },
};
const NAMES = Object.keys(OPTIONS) as (keyof RoomRequest)[];

function checkSecret(secret: Partial<Secret> | null): void {
  const { name, site, value } = secret ?? {};
  if (!isText(name) || !/^\w+$/.test(name))
    throw new Error('Each of "secrets" needs a "name" of letters, digits and _');
  if (!isAddress(site)) throw new Error(`The "site" of ${name} has to be ${ADDRESS}`);
  if (!isText(value)) throw new Error(`The secret ${name} has no "value"`);
}

/** Validates a program's request to a server for a room. Throws an error that says what is wrong. */
export function parseRequest(asked: unknown): RoomRequest {
  if (!asked || typeof asked !== "object" || !("start" in asked))
    throw new Error(`Send {"start": "https://…"}, and as you need them: ${NAMES.slice(1).join(", ")}`);
  for (const [name, value] of Object.entries(asked)) {
    const option = OPTIONS[name as keyof RoomRequest];
    if (!Object.hasOwn(OPTIONS, name))
      throw new Error(`A room has no "${name}". It has: ${NAMES.join(", ")}`);
    if (!option.isRight(value)) throw new Error(`"${name}" has to be ${option.expects}`);
  }
  const request = asked as RoomRequest;
  for (const secret of request.secrets ?? []) checkSecret(secret);
  return request;
}

/** The part of --help about the flags. */
export const FLAGS_HELP = NAMES.flatMap((name) => {
  const { flag } = OPTIONS[name];
  if (!flag) return [];
  const head = `  --${flag.name}${flag.value ? ` ${flag.value}` : ""}`;
  return [`${head}\n      ${flag.about.replaceAll("\n", "\n      ")}`];
}).join("\n");

type Flags = Readonly<Record<string, string | boolean | readonly string[] | undefined>>;

/** Parses the command line that opens a room. `more` are the flags that the command takes in addition. */
export function parseCommandLine(
  args: readonly string[],
  env: Environment,
  more: readonly string[] = [],
): { request: RoomRequest; flags: Flags } {
  const flagged = NAMES.flatMap((name) => (OPTIONS[name].flag ? [{ name, flag: OPTIONS[name].flag }] : []));
  const { positionals, values } = parseArgs({
    args: [...args],
    allowPositionals: true,
    options: Object.fromEntries<ParseArgsOptionDescriptor>([
      ...flagged.map(({ flag }): [string, ParseArgsOptionDescriptor] => [
        flag.name,
        { type: flag.value ? "string" : "boolean", multiple: flag.isRepeatable ?? false },
      ]),
      ...more.map((name): [string, ParseArgsOptionDescriptor] => [name, { type: "string" }]),
    ]),
  });
  const [start = "", ...others] = positionals;
  if (!isAddress(start)) throw new Error(`Not an address: ${start}. It begins with https:// or http://`);
  if (others.length) throw new Error(`One address opens a room. For ${others.join(", ")}, use --allow`);
  const request: Record<string, unknown> = { start };
  if (env.BELLJAR_PROXY) request.proxy = env.BELLJAR_PROXY;
  for (const { name, flag } of flagged) {
    const given = values[flag.name];
    if (given === undefined) continue;
    request[name] = flag.read ? flag.read(given, env) : given;
    if (!OPTIONS[name].isRight(request[name]))
      throw new Error(`--${flag.name} ${given}: it has to be ${OPTIONS[name].expects}`);
  }
  return { request: request as unknown as RoomRequest, flags: values as Flags };
}
