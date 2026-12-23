// SPDX-License-Identifier: Apache-2.0
// Where this user's saved logins are, and the key that seals them. The SDK, the daemon and `belljar fetch` share them.
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  EncryptedProfileStore,
  FileProfileStorage,
  generateProfileMasterKey,
  ProfileError,
} from "./profiles.ts";

export interface ProfilePlace {
  /** Default: `BELLJAR_PROFILE_DIR`, then `profiles` in `BELLJAR_HOME` or `~/.belljar`. */
  readonly dir?: string;
  /** Default: `BELLJAR_PROFILE_KEY`. */
  readonly key?: string;
  /** Default: `BELLJAR_PROFILE_KEY_FILE`, then `master.key` in the folder, which the first save makes. */
  readonly keyFile?: string;
}

/** 32 bytes as they are, in hex, or in base64. */
export function parseProfileKey(raw: Uint8Array | string, from: string): Uint8Array {
  const text = Buffer.from(raw).toString("utf8").trim();
  const key =
    raw.length === 32 && typeof raw !== "string"
      ? raw
      : Buffer.from(text, /^[0-9a-f]{64}$/i.test(text) ? "hex" : "base64");
  if (key.length === 32) return new Uint8Array(key);
  throw new ProfileError(
    "key_invalid",
    `${from} is not a key: it must be 32 bytes, as they are, in hex or in base64`,
  );
}

/** Of two processes that make one at the same moment, both use the first. */
function makeKey(path: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const draft = `${path}.${process.pid}`;
  try {
    writeFileSync(draft, `${Buffer.from(generateProfileMasterKey()).toString("hex")}\n`, { mode: 0o600 });
    linkSync(draft, path);
  } catch (error) {
    if ((error as { code?: string }).code !== "EEXIST") throw error;
  } finally {
    rmSync(draft, { force: true });
  }
}

/** The key is looked for when it is needed, so that nothing is written before a login is saved. */
export function openProfileFolder(place: ProfilePlace = {}): EncryptedProfileStore {
  const from = (name: string) => process.env[name]?.trim() || undefined;
  const home = from("BELLJAR_HOME") ?? join(homedir(), ".belljar");
  const dir = place.dir ?? from("BELLJAR_PROFILE_DIR") ?? join(home, "profiles");
  const chosen = place.keyFile ?? (place.key ? undefined : from("BELLJAR_PROFILE_KEY_FILE"));
  const key = place.key ?? (chosen ? undefined : from("BELLJAR_PROFILE_KEY"));
  const file = chosen ?? join(dir, "master.key");
  const masterKey = () => {
    if (key) return parseProfileKey(key, "BELLJAR_PROFILE_KEY");
    if (!existsSync(file)) {
      const isUsed =
        existsSync(dir) && readdirSync(dir, { withFileTypes: true }).some((one) => one.isDirectory());
      if (chosen || isUsed)
        throw new ProfileError(
          "key_missing",
          chosen
            ? `There is no key file ${file}`
            : `${dir} has saved logins, but their key is gone: ${file} is not there. Bring it back, or remove the logins`,
        );
      makeKey(file);
    }
    return parseProfileKey(readFileSync(file), file);
  };
  return new EncryptedProfileStore({ masterKey, storage: new FileProfileStorage(dir) });
}
