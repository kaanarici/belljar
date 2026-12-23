// SPDX-License-Identifier: Apache-2.0
// Where a machine keeps its saved logins and the key that seals them. A login is only called saved when a server that
// is started at that moment, with the same settings, would open it. So the key and the folder are looked at as they
// lie on the disk each time, and nothing is remembered.
import { randomUUID } from "node:crypto";
import {
  constants,
  copyFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  type AuditLog,
  badRequest,
  type EncryptedProfileRecord,
  HttpError,
  type WireErrorCode,
} from "@belljar/contracts";
import {
  EncryptedProfileStore,
  FileProfileStorage,
  generateProfileMasterKey,
  type LoadedProfile,
  onDisk,
  ProfileAuthError,
  ProfileRefusedError,
  ProfileStoreError,
  ProfileVersionConflictError,
  unseal,
  writeThrough,
} from "@belljar/runtime";
import { forbidden } from "./auth.ts";

/** Where a disk has no links, a new key is there a moment before it is whole. */
const KEY_WRITE_MS = 1_000;

/** 32 bytes, as they are, in hex or in base64. */
function parseKey(raw: Buffer): Uint8Array | undefined {
  const text = raw.toString("utf8").trim();
  const isHex = /^[0-9a-f]{64}$/i.test(text);
  if (!isHex && raw.length !== 32 && !/^[a-z0-9+/]{43}=?$/i.test(text)) return undefined;
  return new Uint8Array(raw.length === 32 ? raw : Buffer.from(text, isHex ? "hex" : "base64"));
}

/** Undefined when there is no key file. */
const readKey = (keyFile: string): Uint8Array | undefined => onDisk(keyFile, () => waitForKey(keyFile));
function waitForKey(keyFile: string): Uint8Array | undefined {
  for (;;) {
    if (!existsSync(keyFile)) {
      if (!lstatSync(keyFile, { throwIfNoEntry: false })) return undefined;
      throw new ProfileStoreError("key_missing", `${keyFile} is a link to a file that is not there`);
    }
    const key = parseKey(readFileSync(keyFile));
    if (key) return key;
    // Either way, because the time of a file is finer than the clock.
    if (Math.abs(Date.now() - statSync(keyFile).mtimeMs) > KEY_WRITE_MS)
      throw new ProfileStoreError(
        "key_damaged",
        `Invalid profile master key file ${keyFile}: expected 32 raw bytes, 64 hex chars, or 32-byte base64. Restore it from a copy.`,
      );
    Bun.sleepSync(20);
  }
}

const isTaken = (error: unknown) => (error as NodeJS.ErrnoException).code === "EEXIST";

/** Writes a new key. Never over another: somebody else may have been first, and may have used it. */
function createKey(keyFile: string): void {
  mkdirSync(dirname(keyFile), { recursive: true, mode: 0o700 });
  const draft = `${keyFile}.${randomUUID()}`;
  try {
    writeThrough(draft, `${Buffer.from(generateProfileMasterKey()).toString("hex")}\n`);
    try {
      // There as a whole or not at all.
      linkSync(draft, keyFile);
    } catch (error) {
      if (isTaken(error)) return;
      // Some disks have no links.
      try {
        copyFileSync(draft, keyFile, constants.COPYFILE_EXCL);
      } catch (failure) {
        if (isTaken(failure)) return;
        // Half a key would pass for a damaged one from now on.
        rmSync(keyFile, { force: true });
        throw failure;
      }
    }
  } finally {
    rmSync(draft, { force: true });
  }
}

function opens(login: EncryptedProfileRecord, key: Uint8Array): boolean {
  try {
    unseal(login, key);
    return true;
  } catch {
    return false;
  }
}

/** What decides which logins a server opens. */
export interface LoginPlace {
  readonly dir: string;
  readonly keyFile: string;
  readonly principalId?: string;
}
const isSameFile = (a: string, b: string) =>
  a === b || (existsSync(a) && existsSync(b) && realpathSync(a) === realpathSync(b));
export const isSamePlace = (a: LoginPlace, b: LoginPlace): boolean =>
  a.principalId === b.principalId && isSameFile(a.dir, b.dir) && isSameFile(a.keyFile, b.keyFile);

export class LoginFolder implements LoginPlace {
  readonly dir: string;
  readonly keyFile: string;
  readonly #files: FileProfileStorage;

  /**
   * What somebody chose has to be there. If it is not, its disk is probably not mounted, and what is saved in its
   * place would be out of sight as soon as it is.
   */
  constructor(private readonly chosen: Partial<LoginPlace> = {}) {
    const home = process.env.BELLJAR_HOME?.trim() || join(homedir(), ".belljar");
    this.dir = resolve(chosen.dir ?? join(home, "profiles"));
    this.keyFile = resolve(chosen.keyFile ?? join(this.dir, "master.key"));
    this.#files = new FileProfileStorage(this.dir, {
      mustExist: chosen.dir !== undefined,
      confirm: (login, path) => this.#confirm(login, path),
    });
  }

  /** Writes nothing before a login is saved. */
  get store(): EncryptedProfileStore {
    return new EncryptedProfileStore({ masterKey: () => this.#key(), storage: this.#files });
  }

  /** Whether a key opens any login here. Undefined when there is none that it should open. */
  #fits(key: Uint8Array): boolean | undefined {
    let fits: boolean | undefined;
    for (const login of this.#files.all()) {
      if (login?.revokedAtMs !== undefined) continue;
      if (login && opens(login, key)) return true;
      fits = false;
    }
    return fits;
  }

  /** The key as it is now, or a new one for a folder that holds nothing. */
  #key(): Uint8Array {
    const { keyFile } = this;
    // Looked for before the key: a login is only written once its key is there.
    const isEmpty = this.#files.all().next().done;
    const key = readKey(keyFile);
    if (key && this.#fits(key) === false) throw this.#wrongKey();
    if (key) return key;
    if (!isEmpty) throw this.#missingKey();
    if (this.chosen.keyFile !== undefined)
      throw new ProfileStoreError(
        "key_missing",
        `${keyFile} is not there. Mount its disk, or make a new key: (umask 077; openssl rand -hex 32 > ${keyFile})`,
      );
    onDisk(keyFile, () => createKey(keyFile));
    return this.#key();
  }

  #missingKey(): ProfileStoreError {
    const { dir, keyFile } = this;
    return new ProfileStoreError("key_missing", `${dir} holds logins, but their key is not in ${keyFile}`);
  }
  #wrongKey(): ProfileStoreError {
    return new ProfileStoreError(
      "key_wrong",
      `none of the logins in ${this.dir} opens with the key in ${this.keyFile}: it is not their key, or they are damaged`,
    );
  }

  #confirm(login: EncryptedProfileRecord, path: string): void {
    const key = readKey(this.keyFile);
    if (!key) throw this.#missingKey();
    if (opens(login, key)) return;
    if (!this.#fits(key)) throw this.#wrongKey();
    throw new ProfileStoreError(
      "login_damaged",
      `${path} does not open with the key in ${this.keyFile}, though others do; restore it, or remove it to start over`,
    );
  }
}

/** A refusal that says what to do about it. */
export function refusedProfile(status: number, code: WireErrorCode, why: string, detail: string): HttpError {
  const reason = `profile_${why}`;
  return new HttpError(status, code, reason, undefined, { message: `${code}: ${reason}: ${detail}` });
}

/** What the caller hears of it. What is wrong with this machine is told to whoever runs it. */
export function profileRefusal(error: unknown): unknown {
  if (error instanceof ProfileVersionConflictError)
    return new HttpError(409, "stale_generation", "profile_version_conflict");
  if (error instanceof ProfileAuthError) return forbidden(`profile_${error.reason}`);
  if (error instanceof ProfileRefusedError)
    return refusedProfile(400, "bad_request", error.reason, error.message);
  if (!(error instanceof ProfileStoreError)) return error;
  console.error(`belljar-daemon: ${error.message}`);
  return new HttpError(500, "internal_error", `profile_${error.reason}`);
}

/** Someone else's profile answers like one that does not exist. */
export async function loadProfile(
  store: EncryptedProfileStore | undefined,
  audit: AuditLog,
  principalId: string,
  profileId: string,
  allowedOrigins?: readonly string[],
): Promise<LoadedProfile> {
  if (!store) throw badRequest("profile_store_unavailable");
  const loaded = await store.loadAsync({ principalId, profileId, allowedOrigins }).catch((error: unknown) => {
    throw profileRefusal(error);
  });
  if (!loaded) throw new HttpError(404, "not_found", "profile_not_found");
  audit.record({ event: "profile.loaded", principalId, resourceId: profileId, outcome: "ok" });
  return loaded;
}
