// SPDX-License-Identifier: Apache-2.0
// Zero-dependency 1Password (`op://`) reference resolver and lease secret manifest loader.
import { execFile } from "node:child_process";
import { closeSync, constants as fsConstants, fstatSync, openSync, readFileSync } from "node:fs";
import {
  decodeRegisterLeaseSecretRequest,
  isValidSecretName,
  MAX_SECRET_VALUE_BYTES,
  MAX_SECRETS_PER_LEASE,
  type RegisterLeaseSecretRequest,
  type SecretInjectionRule,
  type SecretType,
  SecretVaultError,
} from "@belljar/contracts/secrets";

export const ONEPASSWORD_DEFAULT_TIMEOUT_MS = 15_000;
const MAX_MANIFEST_BYTES = 1024 * 1024;

const ONEPASSWORD_PREFIX = "op://";
const ONEPASSWORD_MAX_REF_LENGTH = 512;
const ONEPASSWORD_MAX_SEGMENT_LENGTH = 128;
const ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MANIFEST_TOP_LEVEL_KEYS = new Set(["secrets"]);
const MANIFEST_ENTRY_KEYS = new Set([
  "name",
  "allowedOrigins",
  "value",
  "env",
  "valueRef",
  "type",
  "minLength",
  "inject",
  "allowDomFill",
]);

function invalidSecret(detail: string): SecretVaultError {
  return new SecretVaultError("invalid_secret", detail);
}

export interface ResolveOnePasswordOptions {
  readonly opPath?: string;
  readonly timeoutMs?: number;
  readonly env?: NodeJS.ProcessEnv;
  /** Injectable executor for deterministic tests; defaults to `execFile(opPath ?? "op", args, { shell: false, ... })`. */
  readonly execOp?: (
    args: readonly string[],
    options: { readonly timeoutMs: number; readonly env?: NodeJS.ProcessEnv },
  ) => Promise<string>;
}

export interface SecretManifestEntry {
  readonly name: string;
  readonly allowedOrigins: readonly string[];
  /** Inline literal value (only from a 0600 file or programmatic config, never CLI argv). */
  readonly value?: string;
  /** Environment variable name (`^[A-Za-z_][A-Za-z0-9_]*$`) holding the secret value. */
  readonly env?: string;
  /** 1Password reference (`op://vault/item/[section/]field`). */
  readonly valueRef?: string;
  readonly type?: SecretType;
  readonly minLength?: number;
  readonly inject?: SecretInjectionRule;
  readonly allowDomFill?: boolean;
}

export interface ResolveSecretEntriesOptions extends ResolveOnePasswordOptions {
  /** Environment map used to resolve manifest `env` entries (default: `process.env`). */
  readonly env?: NodeJS.ProcessEnv;
  /** Separate environment handed to the `op` CLI subprocess (default: `process.env`, never narrowed by `env`). */
  readonly opEnv?: NodeJS.ProcessEnv;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasInvalidRefChars(segment: string): boolean {
  for (let i = 0; i < segment.length; i++) {
    const code = segment.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
    if (segment[i] === "?" || segment[i] === "#" || segment[i] === "\\") return true;
  }
  return false;
}

/** Returns true only for well-formed 3- or 4-segment `op://` secret references safe to pass to `op read`. */
export function isOnePasswordRef(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (!value.startsWith(ONEPASSWORD_PREFIX) || value.length > ONEPASSWORD_MAX_REF_LENGTH) return false;
  const segments = value.slice(ONEPASSWORD_PREFIX.length).split("/");
  if (segments.length !== 3 && segments.length !== 4) return false;
  for (const seg of segments) {
    if (seg.length === 0 || seg.length > ONEPASSWORD_MAX_SEGMENT_LENGTH) return false;
    if (seg.trim().length === 0) return false;
    if (seg.startsWith("-") || seg === "." || seg === "..") return false;
    if (hasInvalidRefChars(seg)) return false;
  }
  return true;
}

function execOpCli(
  opPath: string,
  args: readonly string[],
  timeoutMs: number,
  env: NodeJS.ProcessEnv,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const opts = {
      encoding: "utf8" as const,
      shell: false,
      timeout: timeoutMs,
      maxBuffer: MAX_SECRET_VALUE_BYTES + 1024,
      windowsHide: true,
      env,
    };
    execFile(opPath, [...args], opts, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });
}

function classifyOpError(error: unknown): SecretVaultError {
  if (error !== null && typeof error === "object") {
    const info = error as { code?: unknown; killed?: unknown };
    if (info.code === "ENOENT") return invalidSecret('1Password CLI ("op") not found on PATH');
    if (info.killed === true || info.code === "ETIMEDOUT") {
      return invalidSecret("1Password CLI timed out resolving reference");
    }
  }
  return invalidSecret("1Password CLI failed to resolve reference");
}

/** Resolves a validated `op://` reference via `op read --no-newline` without leaking secret content in errors. */
export async function resolveOnePasswordRef(
  ref: string,
  options?: ResolveOnePasswordOptions,
): Promise<string> {
  if (!isOnePasswordRef(ref)) throw invalidSecret("invalid 1Password op:// reference");
  const timeoutMs = options?.timeoutMs ?? ONEPASSWORD_DEFAULT_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw invalidSecret("invalid 1Password timeout");
  const args = ["read", "--no-newline", ref] as const;
  let raw: string;
  try {
    raw = options?.execOp
      ? await options.execOp(args, {
          timeoutMs,
          ...(options.env !== undefined ? { env: options.env } : {}),
        })
      : await execOpCli(options?.opPath ?? "op", args, timeoutMs, options?.env ?? process.env);
  } catch (error) {
    throw classifyOpError(error);
  }
  if (typeof raw !== "string") throw invalidSecret("1Password CLI failed to resolve reference");
  const resolved = raw.replace(/\r?\n$/, "");
  if (resolved.length === 0) throw invalidSecret("1Password reference resolved to an empty value");
  if (Buffer.byteLength(resolved, "utf8") > MAX_SECRET_VALUE_BYTES) {
    throw invalidSecret("resolved 1Password secret exceeds max size");
  }
  return resolved;
}

async function resolveEntrySource(
  entryName: string,
  entry: Record<string, unknown>,
  options: ResolveSecretEntriesOptions | undefined,
): Promise<string> {
  const hasValue = entry.value !== undefined;
  const hasEnv = entry.env !== undefined;
  const hasValueRef = entry.valueRef !== undefined;
  if ((hasValue ? 1 : 0) + (hasEnv ? 1 : 0) + (hasValueRef ? 1 : 0) !== 1) {
    throw invalidSecret(`${entryName}: specify exactly one of value, env, or valueRef`);
  }
  if (hasValue) {
    if (typeof entry.value !== "string" || entry.value.length === 0) {
      throw invalidSecret(`${entryName}: invalid_secret_value`);
    }
    return entry.value;
  }
  if (hasEnv) {
    if (typeof entry.env !== "string" || !ENV_VAR_NAME_RE.test(entry.env)) {
      throw invalidSecret(`${entryName}: invalid env var name`);
    }
    const envMap = options?.env ?? process.env;
    const envValue = Object.hasOwn(envMap, entry.env) ? envMap[entry.env] : undefined;
    if (typeof envValue !== "string" || envValue.length === 0) {
      throw invalidSecret(`${entryName}: environment variable "${entry.env}" is missing or empty`);
    }
    return envValue;
  }
  const opOptions: ResolveOnePasswordOptions | undefined = options
    ? {
        ...(options.opPath !== undefined ? { opPath: options.opPath } : {}),
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        ...(options.execOp !== undefined ? { execOp: options.execOp } : {}),
        env: options.opEnv ?? process.env,
      }
    : undefined;
  return resolveOnePasswordRef(entry.valueRef as string, opOptions);
}

/** Validates and resolves manifest secret entries from literal values, environment variables, or `op://` refs. */
export async function resolveSecretEntries(
  entries: readonly unknown[],
  options?: ResolveSecretEntriesOptions,
): Promise<RegisterLeaseSecretRequest[]> {
  if (!Array.isArray(entries)) throw invalidSecret("secrets must be an array");
  if (entries.length > MAX_SECRETS_PER_LEASE) {
    throw new SecretVaultError(
      "secret_limit_exceeded",
      `at most ${MAX_SECRETS_PER_LEASE} secrets are allowed per lease`,
    );
  }
  const seen = new Set<string>();
  const resolved: RegisterLeaseSecretRequest[] = [];
  for (const [index, raw] of entries.entries()) {
    if (!isPlainObject(raw)) throw invalidSecret(`secrets[${index}]: entry must be an object`);
    const unknownKey = Object.keys(raw).find((key) => !MANIFEST_ENTRY_KEYS.has(key));
    if (unknownKey !== undefined) throw invalidSecret(`secrets[${index}]: unknown_field:${unknownKey}`);
    if (!isValidSecretName(raw.name)) throw invalidSecret(`secrets[${index}]: invalid_secret_name`);
    const entryName = raw.name;
    if (seen.has(entryName)) throw invalidSecret(`${entryName}: duplicate secret name`);
    seen.add(entryName);

    const value = await resolveEntrySource(entryName, raw, options);
    const decoded = decodeRegisterLeaseSecretRequest({
      name: entryName,
      value,
      allowedOrigins: raw.allowedOrigins,
      ...(raw.type !== undefined ? { type: raw.type } : {}),
      ...(raw.minLength !== undefined ? { minLength: raw.minLength } : {}),
      ...(raw.inject !== undefined ? { inject: raw.inject } : {}),
      ...(raw.allowDomFill !== undefined ? { allowDomFill: raw.allowDomFill } : {}),
    });
    if (!decoded.ok) throw invalidSecret(`${entryName}: ${decoded.reason}`);
    resolved.push(decoded.value);
  }
  return resolved;
}

function readPrivateManifestFd(filePath: string): string {
  let flags = fsConstants.O_RDONLY;
  if (typeof fsConstants.O_NOFOLLOW === "number") flags |= fsConstants.O_NOFOLLOW;
  if (typeof fsConstants.O_NONBLOCK === "number") flags |= fsConstants.O_NONBLOCK;
  let fd: number;
  try {
    fd = openSync(filePath, flags);
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (code === "ELOOP") throw invalidSecret("secrets manifest must not be a symbolic link");
    throw invalidSecret("secrets manifest could not be opened");
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw invalidSecret("secrets manifest must be a regular file");
    if (process.platform !== "win32" && (stat.mode & 0o077) !== 0) {
      throw invalidSecret("secrets manifest must not be group- or world-accessible (chmod 0600)");
    }
    if (stat.size > MAX_MANIFEST_BYTES) {
      throw invalidSecret(`secrets manifest exceeds max size (${MAX_MANIFEST_BYTES} bytes)`);
    }
    const buf = readFileSync(fd);
    if (buf.byteLength > MAX_MANIFEST_BYTES) {
      throw invalidSecret(`secrets manifest exceeds max size (${MAX_MANIFEST_BYTES} bytes)`);
    }
    return buf.toString("utf8");
  } finally {
    closeSync(fd);
  }
}

/** Loads a mode-0600 JSON secrets manifest (`{ secrets: [...] }`) without symlink/TOCTOU gaps. */
export async function loadSecretManifest(
  filePath: string,
  options?: ResolveSecretEntriesOptions,
): Promise<RegisterLeaseSecretRequest[]> {
  const raw = readPrivateManifestFd(filePath);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw invalidSecret("secrets manifest is not valid JSON");
  }
  if (!isPlainObject(parsed)) throw invalidSecret("secrets manifest must be a JSON object");
  const unknownKey = Object.keys(parsed).find((key) => !MANIFEST_TOP_LEVEL_KEYS.has(key));
  if (unknownKey !== undefined) throw invalidSecret(`secrets manifest: unknown_field:${unknownKey}`);
  if (!Array.isArray(parsed.secrets)) throw invalidSecret('secrets manifest: "secrets" must be an array');
  return resolveSecretEntries(parsed.secrets, options);
}
