// SPDX-License-Identifier: Apache-2.0
// Where a host keeps its saved logins and the key that encrypts them. The daemon, `belljar profile import` and
// `belljar fetch --profile` all resolve it here, so a login saved by one opens in the others.
import { randomBytes } from "node:crypto";
import {
  constants,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { debuglog } from "node:util";
import type { EncryptedProfileRecord } from "@belljar/contracts";
import {
  asyncFileStorage,
  EncryptedProfileStore,
  FileProfileStorage,
  generateProfileMasterKey,
  onDisk,
  ProfileAuthError,
  ProfileStoreError,
} from "@belljar/runtime";

export interface ProfileDir {
  readonly dir: string;
  readonly keyFile: string;
}

/** Explicit values, else `BELLJAR_PROFILE_DIR` and `BELLJAR_PROFILE_KEY_FILE`, else `~/.belljar/profiles`. */
export function resolveProfileDir(
  explicit: { dir?: string | undefined; keyFile?: string | undefined } = {},
  env: Record<string, string | undefined> = process.env,
): ProfileDir {
  const chosen = explicit.dir ?? env.BELLJAR_PROFILE_DIR?.trim();
  const home = env.BELLJAR_HOME?.trim() || join(homedir(), ".belljar");
  const dir = resolve(chosen || join(home, "profiles"));
  const keyFile = explicit.keyFile ?? env.BELLJAR_PROFILE_KEY_FILE?.trim();
  return { dir, keyFile: keyFile ? resolve(keyFile) : join(dir, "master.key") };
}

/** A key file holds 32 raw bytes, 64 hex characters, or 32 bytes of base64. */
function parseKey(raw: Buffer): Uint8Array | null {
  if (raw.byteLength === 32) return new Uint8Array(raw);
  const text = raw.toString("utf8").trim();
  if (/^[0-9a-fA-F]{64}$/.test(text)) return new Uint8Array(Buffer.from(text, "hex"));
  const b64 = Buffer.from(text, "base64");
  const isBase64 = b64.toString("base64").replace(/=+$/, "") === text.replace(/=+$/, "");
  return b64.byteLength === 32 && isBase64 ? new Uint8Array(b64) : null;
}

/** Null when there is no key file. */
function readKey(keyFile: string): Uint8Array | null {
  if (!existsSync(keyFile)) return null;
  const key = parseKey(onDisk(keyFile, () => readFileSync(keyFile)));
  if (key) return key;
  throw new ProfileStoreError(
    "key_damaged",
    `Invalid profile master key file ${keyFile}: expected 32 raw bytes, 64 hex chars, or 32-byte base64. Restore it from a copy.`,
  );
}

/** Writes a new key (`0600`), or returns false when another process got there first. Never replaces one. */
function createKey(keyFile: string): boolean {
  const text = `${Buffer.from(generateProfileMasterKey()).toString("hex")}\n`;
  mkdirSync(dirname(keyFile), { recursive: true, mode: 0o700 });
  const draft = `${keyFile}.${process.pid}.${randomBytes(6).toString("hex")}`;
  try {
    writeFileSync(draft, text, { mode: 0o600 });
    try {
      // A link appears whole or not at all.
      linkSync(draft, keyFile);
    } catch (error) {
      if (existsSync(keyFile)) return false;
      // exFAT and some network folders have no links.
      debuglog("belljar")(`profile-dir: no link to ${keyFile}: ${String(error)}`);
      try {
        copyFileSync(draft, keyFile, constants.COPYFILE_EXCL);
      } catch (failure) {
        if ((failure as NodeJS.ErrnoException).code === "EEXIST") return false;
        rmSync(keyFile, { force: true });
        throw failure;
      }
    }
    return true;
  } finally {
    rmSync(draft, { force: true });
  }
}

function opens(key: Uint8Array, login: EncryptedProfileRecord): boolean {
  try {
    const { principalId, profileId, keyId } = login;
    // A login that has expired still shows whether the key is right.
    new EncryptedProfileStore({ keys: { [keyId]: key } }).decryptRecord(login, {
      principalId,
      profileId,
      nowMs: 0,
    });
    return true;
  } catch (error) {
    if (error instanceof ProfileAuthError) return false;
    throw error;
  }
}

/**
 * The key for the logins in `profiles`, created only when there are none. With logins there, a missing key means
 * its disk is not mounted or it was moved, and a key that opens none of them is the wrong one: going on with
 * another key would split the folder, or replace a login nobody could get back.
 */
export function openProfileKey(profiles: ProfileDir): { key: Uint8Array; created: boolean } {
  const { dir, keyFile } = profiles;
  const logins = new FileProfileStorage(dir).all();
  // Looked for before the key: a login is only written once its key is, so one seen here has a key by now.
  let login = logins.next();
  const key = readKey(keyFile);
  if (!key) {
    if (!login.done)
      throw new ProfileStoreError("key_missing", `${dir} holds logins, but their key is not in ${keyFile}`);
    const created = onDisk(keyFile, () => createKey(keyFile));
    return { key: readKey(keyFile) as Uint8Array, created };
  }
  let unopened = 0;
  for (; !login.done; login = logins.next()) {
    if (!login.value || login.value.revokedAtMs !== undefined) continue;
    if (opens(key, login.value)) return { key, created: false };
    unopened++;
  }
  if (unopened > 0)
    throw new ProfileStoreError("key_wrong", `none of the logins in ${dir} opens with the key in ${keyFile}`);
  return { key, created: false };
}

/** The store in `profiles`, for a server. Nothing is written, not even the key, until a login is saved. */
export function openProfileStore(profiles: ProfileDir): EncryptedProfileStore {
  return new EncryptedProfileStore({
    masterKey: () => openProfileKey(profiles).key,
    asyncStorage: asyncFileStorage(new FileProfileStorage(profiles.dir)),
  });
}
