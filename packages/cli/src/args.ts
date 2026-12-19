// SPDX-License-Identifier: Apache-2.0
import { parseArgs } from "node:util";

export interface CliOptionSpec {
  readonly type: "string" | "boolean";
  readonly short?: string;
  readonly multiple?: boolean;
  readonly valueName?: string;
  readonly help?: string;
}

export type CliOptionSpecMap = Record<string, CliOptionSpec>;

export function flag(help: string): CliOptionSpec {
  return { type: "boolean", help };
}

export function option(valueName: string, help: string): CliOptionSpec {
  return { type: "string", valueName, help };
}

export type ParsedOptionValue = string | boolean | (string | boolean)[] | undefined;

export interface ParsedCliArgs {
  readonly values: Record<string, ParsedOptionValue>;
  readonly positionals: string[];
}

export type ParseCommandArgsResult =
  | { readonly kind: "help" }
  | ({ readonly kind: "ok" } & ParsedCliArgs)
  | { readonly kind: "error"; readonly message: string };

export interface CliCommandSpec {
  readonly name: string;
  readonly usageLine: string;
  readonly summary: string;
  readonly allowPositionals: boolean;
  readonly options: CliOptionSpecMap;
}

export function formatCommandUsage(spec: CliCommandSpec): string {
  const rows: Array<readonly [string, string]> = [];
  for (const [flag, opt] of Object.entries(spec.options)) {
    const shortPrefix = opt.short ? `-${opt.short}, ` : "";
    const valueSuffix = opt.type === "string" && opt.valueName ? ` ${opt.valueName}` : "";
    rows.push([`  ${shortPrefix}--${flag}${valueSuffix}`, opt.help ?? ""]);
  }
  rows.push(["  -h, --help", "Show this help text and exit"]);

  const padWidth = rows.reduce((max, [left]) => Math.max(max, left.length), 0) + 2;
  const optionLines = rows.map(([left, help]) => (help ? `${left.padEnd(padWidth)}${help}` : left));

  return [`belljar ${spec.usageLine}`, "", spec.summary, "", "Options:", ...optionLines].join("\n");
}

export function parseCommandArgs(
  argv: readonly string[],
  options: CliOptionSpecMap,
  allowPositionals: boolean,
  usageText?: string,
): ParseCommandArgsResult {
  if (argv.includes("--help") || argv.includes("-h")) {
    return { kind: "help" };
  }

  const nodeOptions: Record<string, { type: "string" | "boolean"; short?: string; multiple?: boolean }> = {
    help: { type: "boolean", short: "h" },
  };
  for (const [name, opt] of Object.entries(options)) {
    nodeOptions[name] = {
      type: opt.type,
      ...(opt.short ? { short: opt.short } : {}),
      ...(opt.multiple ? { multiple: true } : {}),
    };
  }

  try {
    const parsed = parseArgs({
      args: [...argv],
      strict: true,
      allowPositionals,
      options: nodeOptions,
    });
    const values = parsed.values as Record<string, ParsedOptionValue>;
    if (values.help === true) {
      return { kind: "help" };
    }
    return {
      kind: "ok",
      values,
      positionals: parsed.positionals,
    };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return { kind: "error", message: usageText ? `${msg}\n\n${usageText}` : msg };
  }
}

export function parsePositiveIntOption(
  name: string,
  raw: string | undefined,
  min = 1,
): { readonly ok: true; readonly value?: number } | { readonly ok: false; readonly error: string } {
  if (raw === undefined) return { ok: true };
  const trimmed = raw.trim();
  const expectation = min === 1 ? "positive integer" : `integer >= ${min}`;
  if (!/^\d+$/.test(trimmed)) {
    return { ok: false, error: `Invalid ${name}: "${raw}" (expected ${expectation})` };
  }
  const n = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(n) || n < min) {
    return { ok: false, error: `Invalid ${name}: "${raw}" (expected ${expectation})` };
  }
  return { ok: true, value: n };
}

export function getTrimmedString(val: ParsedOptionValue): string | undefined {
  if (typeof val !== "string") return undefined;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function getStringList(val: ParsedOptionValue): string[] {
  if (!Array.isArray(val)) return [];
  return val.filter((v): v is string => typeof v === "string" && v.trim().length > 0);
}

export function emitOutput(jsonOnly: boolean, payload: unknown, plainText?: string): void {
  if (jsonOnly) {
    console.log(JSON.stringify(payload, null, 2));
  } else if (plainText !== undefined) {
    console.log(plainText);
  }
}

export function emitError(jsonOnly: boolean, code: string, message: string, exitCode: number): number {
  if (jsonOnly) {
    console.log(JSON.stringify({ ok: false, code, error: message }, null, 2));
  } else {
    console.error(message);
  }
  return exitCode;
}
