// SPDX-License-Identifier: Apache-2.0
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import {
  decode,
  decodeRegisterLeaseSecretRequest,
  list,
  MAX_SECRETS_PER_LEASE,
  object,
  type RegisterLeaseSecretRequest,
  record,
  type SecretScopeOptions,
  SecretVaultError,
} from "@belljar/contracts";

/** One secret of a manifest: its value, or the environment variable that holds it. */
export type SecretManifestEntry = Omit<SecretScopeOptions, "principalId"> & {
  readonly name: string;
  readonly value?: string;
  readonly env?: string;
};

const MAX_MANIFEST_BYTES = 1024 * 1024;
const manifest = object<{ secrets: Record<string, unknown>[] }>(
  { secrets: list(record, MAX_SECRETS_PER_LEASE) },
  { required: ["secrets"] },
);
const invalid = (detail: string) => new SecretVaultError("invalid_secret", `secrets manifest: ${detail}`);

/** Reads a file only its owner can read, never through a symlink. */
function readPrivateFile(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const { mode, size } = fstatSync(fd);
    if ((mode & constants.S_IFMT) !== constants.S_IFREG) throw new Error("not a regular file");
    if (mode & 0o077) throw new Error("must not be group- or world-accessible (chmod 0600)");
    if (size > MAX_MANIFEST_BYTES) throw new Error(`exceeds max size (${MAX_MANIFEST_BYTES} bytes)`);
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

/** Loads `{ "secrets": [{ name, allowedOrigins, value | env, ... }] }`; errors never quote a value. */
export async function loadSecretManifest(
  path: string,
  { env = process.env }: { env?: NodeJS.ProcessEnv } = {},
): Promise<RegisterLeaseSecretRequest[]> {
  let raw: unknown;
  try {
    raw = JSON.parse(readPrivateFile(path));
  } catch (error) {
    throw invalid(error instanceof SyntaxError ? "is not valid JSON" : String((error as Error).message));
  }
  const decoded = decode(manifest, raw, "must be a JSON object");
  if (!decoded.ok) throw invalid(decoded.reason);
  const names = new Set<unknown>();
  return decoded.value.secrets.map(({ env: variable, ...entry }, index) => {
    const fail = (reason: string) => invalid(`secrets[${index}]: ${reason}`);
    if ((variable === undefined) === (entry.value === undefined)) throw fail("needs either value or env");
    const value = typeof variable === "string" && Object.hasOwn(env, variable) ? env[variable] : entry.value;
    if (!value) throw fail(`environment variable ${JSON.stringify(variable)} is missing or empty`);
    const request = decodeRegisterLeaseSecretRequest({ ...entry, value });
    if (!request.ok) throw fail(request.reason);
    if (names.has(request.value.name)) throw fail("duplicate secret name");
    names.add(request.value.name);
    return request.value;
  });
}
