// SPDX-License-Identifier: Apache-2.0
// Where a host keeps its saved logins and the key that encrypts them. The daemon, `belljar profile import` and
// `belljar fetch --profile` all resolve it here, so a login saved by one opens in the others.
import { randomBytes } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { EncryptedProfileStore, FileProfileStorage, generateProfileMasterKey } from "@belljar/runtime";

export interface ProfileDir {
  readonly dir: string;
  readonly keyFile: string;
  /** False when nobody chose the directory and it is this user's default. */
  readonly chosen: boolean;
}

/** Explicit values, else `BELLJAR_PROFILE_DIR` and `BELLJAR_PROFILE_KEY_FILE`, else `~/.belljar/profiles`. */
export function resolveProfileDir(
  explicit: { dir?: string | undefined; keyFile?: string | undefined } = {},
  env: Record<string, string | undefined> = process.env,
): ProfileDir {
  const chosen = explicit.dir ?? (env.BELLJAR_PROFILE_DIR?.trim() || undefined);
  const home = env.BELLJAR_HOME?.trim() || join(homedir(), ".belljar");
  const dir = resolve(chosen ?? join(home, "profiles"));
  const keyFile = explicit.keyFile ?? (env.BELLJAR_PROFILE_KEY_FILE?.trim() || undefined);
  return { dir, keyFile: keyFile ? resolve(keyFile) : join(dir, "master.key"), chosen: chosen !== undefined };
}

/** Reads a key file holding 32 raw bytes, 64 hex characters, or 32 bytes of base64. */
export function readProfileKey(keyFile: string): Uint8Array {
  const raw = readFileSync(keyFile);
  if (raw.byteLength === 32) return new Uint8Array(raw);
  const text = raw.toString("utf8").trim();
  if (/^[0-9a-fA-F]{64}$/.test(text)) return new Uint8Array(Buffer.from(text, "hex"));
  const b64 = Buffer.from(text, "base64");
  if (b64.byteLength === 32 && b64.toString("base64").replace(/=+$/, "") === text.replace(/=+$/, ""))
    return new Uint8Array(b64);
  throw new Error(
    `Invalid profile master key file ${keyFile}: expected 32 raw bytes, 64 hex chars, or 32-byte base64`,
  );
}

/** Reads the key, creating it (`0600`) the first time. Processes that race to create it all get the same key. */
export function loadOrCreateProfileKey(keyFile: string): { key: Uint8Array; created: boolean } {
  if (existsSync(keyFile)) return { key: readProfileKey(keyFile), created: false };
  mkdirSync(dirname(keyFile), { recursive: true, mode: 0o700 });
  const draft = `${keyFile}.${process.pid}.${randomBytes(6).toString("hex")}`;
  writeFileSync(draft, `${Buffer.from(generateProfileMasterKey()).toString("hex")}\n`, { mode: 0o600 });
  let created = true;
  try {
    // A link appears whole or not at all, and never replaces a key another process just made.
    linkSync(draft, keyFile);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    created = false;
  } finally {
    rmSync(draft, { force: true });
  }
  return { key: readProfileKey(keyFile), created };
}

/** The store in `profiles`. Nothing is written, not even the key, until a login is saved. */
export function openProfileStore(profiles: ProfileDir): EncryptedProfileStore {
  return new EncryptedProfileStore({
    masterKey: () => loadOrCreateProfileKey(profiles.keyFile).key,
    storage: new FileProfileStorage(profiles.dir),
  });
}
