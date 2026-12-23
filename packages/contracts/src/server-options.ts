// SPDX-License-Identifier: Apache-2.0
// Command-line options of the daemon and the router. Each also has an environment variable. Secrets are read
// from a file or the environment only: `ps` shows arguments to everyone on the machine.
import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { type ArtifactStore, localArtifacts, s3Artifacts } from "./artifacts.ts";
import { readSecretFile } from "./http-security.ts";

export interface ServerOption {
  readonly help: string;
  readonly env?: string;
  /** What to call the value in the usage text. An option without one is a switch. */
  readonly value?: string;
  readonly isSecret?: true;
  readonly isList?: true;
  /** A whole number in this range. */
  readonly range?: readonly [min: number, max: number];
  readonly oneOf?: readonly string[];
  readonly default?: string | number;
}
type ValueOf<O> = O extends { range: unknown }
  ? number
  : O extends { isList: true }
    ? string[]
    : O extends { oneOf: readonly (infer V)[] }
      ? V
      : O extends { value: string }
        ? string
        : boolean;
export type OptionValues<T> = {
  -readonly [K in keyof T]: T[K] extends { default: unknown } | { isList: true }
    ? ValueOf<T[K]>
    : ValueOf<T[K]> | undefined;
};

type Env = Readonly<Record<string, string | undefined>>;

export class OptionError extends Error {}

const isOn = (raw: string | undefined): boolean | undefined =>
  /^(1|true)$/i.test(raw ?? "") ? true : /^(0|false)$/i.test(raw ?? "") ? false : undefined;

/** Reads every option in `table`; throws `OptionError` with what is wrong. */
export function readOptions<const T extends Readonly<Record<string, ServerOption>>>(
  table: T,
  argv: readonly string[],
  env: Env = process.env,
): OptionValues<T> {
  const options: Record<string, { type: "string" | "boolean"; multiple?: boolean }> = {};
  for (const [name, { value, isSecret, isList }] of Object.entries(table)) {
    if (isSecret && argv.some((arg) => arg === `--${name}` || arg.startsWith(`--${name}=`)))
      throw new OptionError(
        `Refusing secret on CLI argv (--${name} is visible via ps). Use --${name}-file or ${table[name]?.env} instead.`,
      );
    options[isSecret ? `${name}-file` : name] = { type: value ? "string" : "boolean", multiple: isList };
  }
  let given: Record<string, string | boolean | (string | boolean)[] | undefined>;
  try {
    given = parseArgs({ args: [...argv], options, strict: true, allowPositionals: false }).values;
  } catch (error) {
    throw new OptionError((error as Error).message);
  }
  const read = (
    name: string,
    { env: variable = "", value, isSecret, isList, range, oneOf, ...option }: ServerOption,
  ) => {
    if (isList) return given[name] ?? [];
    if (!value) return given[name] ?? isOn(env[variable]?.trim());
    const text = (raw: unknown) => (typeof raw === "string" && raw.trim() ? raw.trim() : undefined);
    if (isSecret) {
      const file = text(given[`${name}-file`]) ?? text(env[`${variable}_FILE`]);
      return file ? readSecretFile(file, { label: name }).trim() : text(env[variable]);
    }
    const raw = text(given[name]) ?? text(env[variable]);
    if (raw === undefined) return option.default;
    const number = Number(raw);
    const isWrong = range
      ? !/^\d+$/.test(raw) || number < range[0] || number > range[1]
      : oneOf !== undefined && !oneOf.includes(raw);
    if (isWrong)
      throw new OptionError(
        `Invalid --${name}: ${raw} (expected ${oneOf?.join("|") ?? range?.join(" to ")})`,
      );
    return range ? number : raw;
  };
  return Object.fromEntries(
    Object.entries(table).map(([name, option]) => [name, read(name, option)]),
  ) as never;
}

export function usage(heading: readonly string[], table: Readonly<Record<string, ServerOption>>): string {
  const lines = Object.entries(table).flatMap(([name, { value, isSecret, help, env, default: fallback }]) => {
    const flag = `  --${name}${isSecret ? "-file <path>" : value ? ` <${value}>` : ""}`;
    const notes = [
      fallback === undefined ? "" : `default: ${fallback}`,
      env ? `env: ${env}${isSecret ? ` or ${env}_FILE` : ""}` : "",
    ].filter(Boolean);
    const text = `${help}${notes.length ? ` (${notes.join(", ")})` : ""}`;
    return flag.length < 37 ? [`${flag.padEnd(37)}${text}`] : [flag, `${" ".repeat(37)}${text}`];
  });
  return [
    ...heading,
    "",
    "Options:",
    ...lines,
    `${"  -h, --help".padEnd(37)}Show this help text and exit`,
  ].join("\n");
}

/** What both servers can be told about where they keep things. */
export const STORAGE_OPTIONS = {
  "artifact-store-dir": {
    env: "BELLJAR_ARTIFACT_STORE_DIR",
    value: "path",
    help: "Keep closed sessions' downloads and traces, workspaces and extensions here",
  },
  "artifact-store-s3-bucket": {
    env: "BELLJAR_ARTIFACT_STORE_S3_BUCKET",
    value: "name",
    help: "...or in this S3, R2 or MinIO bucket",
  },
  "artifact-store-s3-region": {
    env: "BELLJAR_ARTIFACT_STORE_S3_REGION",
    value: "name",
    help: "Bucket region",
  },
  "artifact-store-s3-endpoint": {
    env: "BELLJAR_ARTIFACT_STORE_S3_ENDPOINT",
    value: "url",
    help: "Endpoint of a store other than AWS",
  },
  "artifact-store-s3-prefix": {
    env: "BELLJAR_ARTIFACT_STORE_S3_PREFIX",
    value: "path/",
    help: "Prefix of every key",
  },
  "artifact-store-s3-access-key": {
    env: "BELLJAR_ARTIFACT_STORE_S3_ACCESS_KEY_ID",
    value: "id",
    isSecret: true,
    help: "Access key id",
  },
  "artifact-store-s3-secret-key": {
    env: "BELLJAR_ARTIFACT_STORE_S3_SECRET_ACCESS_KEY",
    value: "key",
    isSecret: true,
    help: "Secret access key",
  },
  "audit-db": {
    env: "BELLJAR_AUDIT_DB",
    value: "path",
    help: "Keep the audit log here instead of in memory",
  },
  "control-db": {
    env: "BELLJAR_CONTROL_DB",
    value: "path",
    help: "Keep webhooks, their deliveries and stored reads here instead of in memory",
  },
  "control-encryption-key": {
    env: "BELLJAR_CONTROL_ENCRYPTION_KEY",
    value: "key",
    isSecret: true,
    help: "32 bytes, hex or base64, that seal webhook secrets",
  },
} as const satisfies Record<string, ServerOption>;

type StorageValues = OptionValues<typeof STORAGE_OPTIONS>;

export function openArtifacts(options: StorageValues, env: Env = process.env): ArtifactStore | undefined {
  const dir = options["artifact-store-dir"];
  const bucket = options["artifact-store-s3-bucket"];
  if (dir && bucket)
    throw new OptionError("Choose --artifact-store-dir or --artifact-store-s3-bucket, not both");
  if (dir) return localArtifacts(dir);
  if (!bucket) return undefined;
  const accessKeyId = options["artifact-store-s3-access-key"];
  const secretAccessKey = options["artifact-store-s3-secret-key"];
  if (!accessKeyId || !secretAccessKey)
    throw new OptionError(
      "--artifact-store-s3-bucket needs --artifact-store-s3-access-key-file and --artifact-store-s3-secret-key-file",
    );
  return s3Artifacts({
    bucket,
    region: options["artifact-store-s3-region"],
    endpoint: options["artifact-store-s3-endpoint"],
    prefix: options["artifact-store-s3-prefix"],
    accessKeyId,
    secretAccessKey,
    sessionToken: env.BELLJAR_ARTIFACT_STORE_S3_SESSION_TOKEN?.trim() || undefined,
  });
}

/** The key for what must not be readable in the database or the store. */
export function encryptionKey(options: StorageValues): Buffer | undefined {
  const raw = options["control-encryption-key"];
  if (!raw) return undefined;
  const key = /^[0-9a-f]{64}$/i.test(raw) ? Buffer.from(raw, "hex") : Buffer.from(raw, "base64");
  if (key.byteLength !== 32)
    throw new OptionError("--control-encryption-key-file must hold 32 bytes, hex or base64");
  return key;
}

/** One digest for one folder, however it is written. */
function digestOf(name: string, value: string): string {
  const path = /_(?:DIR|FILE|PATH|BUNDLE)$/.test(name) ? resolve(value) : undefined;
  const meant = path && existsSync(path) ? realpathSync(path) : (path ?? value);
  return createHash("sha256").update(meant).digest("hex");
}
/**
 * What a private server tells its clients of the variables it was started with, so that theirs are not ignored in
 * silence: a digest of each, as some are secret. Those that `argv` settles are not in it, since they decide nothing.
 */
export function settingsOf(
  options: Readonly<Record<string, ServerOption>>,
  argv: readonly string[],
  env: Env,
): Record<string, string> {
  const isGiven = (name: string) => argv.some((arg) => new RegExp(`^--${name}(?:-file)?(?:=|$)`).test(arg));
  const names = Object.entries(options).flatMap(([name, { env: variable }]) =>
    variable && !isGiven(name) ? variable : [],
  );
  const told = [...names, "BELLJAR_CHROME_PATH", "BELLJAR_PROFILE_KEY"].map((name) => {
    const value = env[name]?.trim();
    return [name, value ? digestOf(name, value) : ""] as const;
  });
  return Object.fromEntries(told);
}
/** The variables of `env` that a server with these settings does not follow. Python and Go do the same. */
export function ignoredSettings(settings: Readonly<Record<string, string>> = {}, env: Env): string[] {
  return Object.entries(settings).flatMap(([name, digest]) => {
    const value = env[name]?.trim();
    return !value || digestOf(name, value) === digest ? [] : name;
  });
}
