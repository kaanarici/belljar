// SPDX-License-Identifier: Apache-2.0
// What all commands have in common: their flags, their help, their answer, and the code they end with.
import { type ParseArgsOptionsConfig, parseArgs } from "node:util";
import {
  ActionRefusalError,
  type AdviceWords,
  adviceFor,
  BelljarError,
  EgressRefusedError,
  messageOf,
} from "@belljar/contracts";

export const EXIT_OK = 0;
export const EXIT_ERROR = 1;
/** The session is over, or its page is no longer what the command was about. */
export const EXIT_STALE = 2;
export const EXIT_REFUSED = 3;
/** No answer came, so nobody can say whether it was done. */
export const EXIT_UNKNOWN = 4;

/** Ends a command without an answer. Scripts read the code, people the message. */
export class CliError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly exitCode: number = EXIT_ERROR,
    /** More for scripts. */
    readonly more: object = {},
  ) {
    super(message);
  }
}
/** A site that only sends its visitors on, as many do to their `www`. No flag helps, but the other address does. */
function whereItLeads(why: string): string | undefined {
  if (!/redirect_(?:blocked|origin_not_allowed)/.test(why)) return undefined;
  const { protocol, host = "" } = URL.parse(/https?:\/\/\S+/.exec(why)?.[0] ?? "") ?? {};
  const guess = host && !host.startsWith("www.") ? `, often ${protocol}//www.${host}` : "";
  return `It leads to another site. Open that address itself${guess}`;
}
/** A refusal with its advice. */
export function refusal(
  { reason, detail, ...about }: { reason: string; detail: string; target?: unknown; url?: string },
  say: AdviceWords,
): CliError {
  const advice = whereItLeads(detail) ?? adviceFor({ reason, detail, ...about }, say);
  return new CliError(reason, advice ? `${detail}. ${advice}` : detail);
}
export const badRequest = (message: string) => new CliError("bad_request", message);

/** What a script gets to see of an error of the daemon. */
export function exitCodeOf({ code, status = 0 }: { code: string; status?: number }): number {
  if (["action_unknown_after_dispatch", "placement_unknown"].includes(code)) return EXIT_UNKNOWN;
  if (status === 410 || ["stale_generation", "lease_expired", "lease_lost"].includes(code)) return EXIT_STALE;
  const isRefused = ["capacity_refused", "EXTENSION_REJECTED", "INVALID_ZIP"].includes(code);
  return isRefused || [401, 403, 429].includes(status) ? EXIT_REFUSED : EXIT_ERROR;
}

/** What to do next, as flags and commands. */
export const FLAGS: AdviceWords = {
  byName: (name) => `--name ${JSON.stringify(name)}`,
  look: `"belljar browse snapshot" shows what is on the page`,
  allow: (origin) => `Allow it with --allow ${origin}`,
  takeBack: `If this pause is yours, end it with "belljar browse resume"; if a person is reviewing the page, wait for them`,
  review: `Look at it with "belljar browse snapshot", then take control back with "belljar browse resume --reviewed"`,
  giveFile: `Give it one with "belljar browse upload <file>", and use the path that prints`,
};

/** Any error as the end of a command. `otherwise` is the code of one that is not ours. */
export function endOf(error: unknown, otherwise: string, say: AdviceWords = FLAGS): CliError {
  if (error instanceof CliError) return error;
  // The SDK says what to do in TypeScript, which nobody writes here.
  if (error instanceof EgressRefusedError || error instanceof ActionRefusalError) {
    const url = error instanceof EgressRefusedError ? error.url : undefined;
    return refusal({ reason: error.reason, detail: error.detail, url }, say);
  }
  const {
    reason,
    code,
    status,
    candidates = [],
  } = Object(error) as Record<string, unknown> & {
    status?: number;
    candidates?: readonly string[];
  };
  const isOurs = (name: unknown): name is string =>
    typeof name === "string" && (error instanceof BelljarError || /^[a-z_]+$/.test(name));
  const refs = candidates.length ? ` (candidates: ${candidates.join(", ")})` : "";
  const name = [reason, code].find(isOurs) ?? otherwise;
  const exitCode = isOurs(code) ? exitCodeOf({ code, status }) : EXIT_ERROR;
  const said = messageOf(error) + refs;
  const advice = whereItLeads(said);
  return new CliError(name, advice ? `${said}. ${advice}` : said, exitCode);
}

/** Nothing listens at the address. */
export const isRefused = (error: unknown): boolean =>
  /^(?:ECONNREFUSED|ConnectionRefused)$/.test(String((error as { code?: unknown }).code));

export interface Option {
  readonly type: "string" | "boolean";
  readonly multiple?: boolean;
  readonly value?: string;
  readonly help?: string;
}
export type Options = Readonly<Record<string, Option>>;
export const flag = (help?: string): Option => ({ type: "boolean", help });
export const option = (value?: string, help?: string): Option => ({ type: "string", value, help });
export const repeated = (value?: string, help?: string): Option => ({
  ...option(value, help),
  multiple: true,
});

type Raw = string | boolean | readonly (string | boolean)[] | undefined;
const trimmed = (raw: Raw) => (typeof raw === "string" && raw.trim()) || undefined;

/** The flags a command was given. */
export class Flags {
  constructor(private readonly values: Readonly<Record<string, Raw>>) {}

  has(name: string): boolean {
    return this.values[name] !== undefined;
  }
  on(name: string): boolean {
    return this.values[name] === true;
  }
  /** Without the flag, what the environment variable says. */
  text(name: string, variable = ""): string | undefined {
    return trimmed(this.values[name]) ?? trimmed(process.env[variable]);
  }
  list(name: string): string[] {
    return [this.values[name] ?? []].flat().flatMap((entry) => trimmed(entry) ?? []);
  }
  /** One of these words, the first when it was not given. */
  oneOf<const T extends string>(name: string, words: readonly [T, ...T[]]): T {
    const given = this.text(name) ?? words[0];
    const word = words.find((one) => one === given);
    if (word) return word;
    throw badRequest(`Invalid --${name}: "${given}" (expected ${words.join("|")})`);
  }
  whole(name: string, min = 1): number | undefined {
    const raw = this.text(name);
    if (raw === undefined) return undefined;
    if (/^\d+$/.test(raw) && Number(raw) >= min && Number.isSafeInteger(Number(raw))) return Number(raw);
    const wanted = min === 1 ? "a positive integer" : `an integer >= ${min}`;
    throw badRequest(`Invalid --${name}: "${raw}" (expected ${wanted})`);
  }
}

export interface Answer {
  /** With `--json`. */
  readonly payload?: unknown;
  /** Without. */
  readonly text?: string;
  readonly exitCode?: number;
}

export interface Command {
  /** What follows `belljar`. Its first word names the command. */
  readonly usage: string;
  readonly summary: string;
  readonly options?: Options;
  /** How many arguments it takes, at least and at most (default: none). */
  readonly takes?: readonly [min: number, max: number];
  run(args: readonly string[], flags: Flags): Promise<Answer | undefined>;
}

export function helpOf({ usage, summary, options }: Pick<Command, "usage" | "summary" | "options">): string {
  // An option without help is not offered.
  const rows = Object.entries({ ...options, help: flag("Show this help text and exit") }).flatMap(
    ([name, { value, help }]) => {
      const short = name === "help" ? "-h, " : "";
      return help ? [[`  ${short}--${name}${value ? ` ${value}` : ""}`, help] as const] : [];
    },
  );
  const width = Math.max(...rows.map(([left]) => left.length)) + 2;
  const lines = rows.map(([left, help]) => left.padEnd(width) + help);
  return [`belljar ${usage}`, "", summary, "", "Options:", ...lines].join("\n");
}

/** What a router calls a session may start with a dash, and is longer than any option. */
const SESSION_ID = /^-[\w-]{63,}(?::[\w.-]+)?$/;

/** Prints the help of a command, its answer, or why there is none, and returns the code to end with. */
export async function runCommand(
  { usage, options = {}, takes: [min, max] = [0, 0], run }: Command,
  argv: readonly string[],
  help: string,
): Promise<number> {
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(help);
    return EXIT_OK;
  }
  const isJson = "json" in options && argv.includes("--json");
  const [name = ""] = usage.split(" ");
  try {
    let parsed: ReturnType<typeof parseArgs>;
    try {
      const config = options as ParseArgsOptionsConfig;
      const ids = argv.filter((word) => SESSION_ID.test(word));
      const args = [...argv.filter((word) => !ids.includes(word)), ...(ids.length ? ["--", ...ids] : [])];
      parsed = parseArgs({ args, strict: true, allowPositionals: max > 0, options: config });
    } catch (error) {
      const [why] = messageOf(error).split(". ");
      const words = usage
        .split(" ")
        .slice(0, name === "browse" ? 2 : 1)
        .join(" ");
      throw badRequest(`${why}. "belljar ${words} --help" lists its options`);
    }
    const { values, positionals } = parsed;
    if (positionals.length < min || positionals.length > max) throw badRequest(`Usage: belljar ${usage}`);
    const { payload, text, exitCode = EXIT_OK } = (await run(positionals, new Flags(values))) ?? {};
    if (isJson) console.log(JSON.stringify(payload, null, 2));
    else if (text !== undefined) console.log(text);
    return exitCode;
  } catch (error) {
    const { code, message, exitCode, more } = endOf(error, `${name}_failed`);
    if (isJson) console.log(JSON.stringify({ ok: false, code, error: message, ...more }, null, 2));
    else console.error(message);
    return exitCode;
  }
}
