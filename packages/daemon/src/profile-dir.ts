// SPDX-License-Identifier: Apache-2.0
// Where a host keeps its saved logins and the key that encrypts them. The daemon, `belljar profile import` and
// `belljar fetch --profile` all go through `LoginFolder`, which holds them to one rule:
//
// A login is only called saved when a server started at that moment, with the same settings, would open it. Every
// save and every open uses the key and the folder as they are on disk right then; nothing is remembered.
import { randomBytes } from "node:crypto";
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
  writeThrough,
} from "@belljar/runtime";

export interface ProfileDir {
  readonly dir: string;
  readonly keyFile: string;
  /**
   * Which of the two someone chose. Those are never created: when one is missing, its disk is probably not mounted,
   * and what is saved in its place would be out of sight as soon as it is.
   */
  readonly chosen: { readonly dir: boolean; readonly keyFile: boolean };
}

/** What decides which logins a server opens. */
export interface LoginPlace {
  readonly dir: string;
  readonly keyFile: string;
  readonly principalId: string;
}

/** Explicit values, else `BELLJAR_PROFILE_DIR` and `BELLJAR_PROFILE_KEY_FILE`, else `~/.belljar/profiles`. */
export function resolveProfileDir(
  explicit: { dir?: string | undefined; keyFile?: string | undefined } = {},
  env: Record<string, string | undefined> = process.env,
): ProfileDir {
  const home = env.BELLJAR_HOME?.trim() || join(homedir(), ".belljar");
  const chosenDir = explicit.dir || env.BELLJAR_PROFILE_DIR?.trim();
  const chosenKey = explicit.keyFile || env.BELLJAR_PROFILE_KEY_FILE?.trim();
  const dir = resolve(chosenDir || join(home, "profiles"));
  return {
    dir,
    keyFile: resolve(chosenKey || join(dir, "master.key")),
    chosen: { dir: Boolean(chosenDir), keyFile: Boolean(chosenKey) },
  };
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

function samePath(a: string, b: string): boolean {
  return a === b || (existsSync(a) && existsSync(b) && realpathSync(a) === realpathSync(b));
}

/** Where a disk has no links, a new key is there a moment before it is whole. */
const KEY_WRITE_MS = 1_000;

/** Null when there is no key file. */
function readKey(keyFile: string): Uint8Array | null {
  return onDisk(keyFile, () => {
    while (true) {
      if (!existsSync(keyFile)) {
        if (!lstatSync(keyFile, { throwIfNoEntry: false })) return null;
        throw new ProfileStoreError("key_missing", `${keyFile} is a link to a file that is not there`);
      }
      const key = parseKey(readFileSync(keyFile));
      if (key) return key;
      // Either way: the file's time is finer than the clock's, so a new one can seem to be from just ahead.
      if (Math.abs(Date.now() - statSync(keyFile).mtimeMs) > KEY_WRITE_MS)
        throw new ProfileStoreError(
          "key_damaged",
          `Invalid profile master key file ${keyFile}: expected 32 raw bytes, 64 hex chars, or 32-byte base64. Restore it from a copy.`,
        );
      Bun.sleepSync(20);
    }
  });
}

/** Writes a new key (`0600`), or returns false when another process got there first. Never replaces one. */
function createKey(keyFile: string): boolean {
  mkdirSync(dirname(keyFile), { recursive: true, mode: 0o700 });
  const draft = `${keyFile}.${process.pid}.${randomBytes(6).toString("hex")}`;
  try {
    writeThrough(draft, `${Buffer.from(generateProfileMasterKey()).toString("hex")}\n`);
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

/** The folder of saved logins and its key, read from disk each time. See the rule at the top of this file. */
export class LoginFolder {
  readonly #profiles: ProfileDir;
  readonly #files: FileProfileStorage;
  #createdKey = false;
  #server: { readonly started: LoginPlace; readonly now: LoginPlace } | undefined;

  constructor(profiles: ProfileDir) {
    this.#profiles = profiles;
    this.#files = new FileProfileStorage(profiles.dir, {
      mustExist: profiles.chosen.dir,
      ready: () => this.#assertServers(),
      confirm: (login, path) => this.#confirm(login, path),
    });
  }

  /** Whether a save here made a new key. */
  get createdKey(): boolean {
    return this.#createdKey;
  }

  /** The store for a program that does one thing and ends. Nothing is written until a login is saved. */
  store(): EncryptedProfileStore {
    return new EncryptedProfileStore({ masterKey: () => this.#key(), storage: this.#files });
  }

  /** The same for a server, which goes on answering while another process holds a login's lock. */
  serverStore(): EncryptedProfileStore {
    return new EncryptedProfileStore({
      masterKey: () => this.#key(),
      asyncStorage: asyncFileStorage(this.#files),
    });
  }

  /**
   * A session outlives the server that started it, and the next one may keep its logins elsewhere. From then on
   * this folder, or this principal's part of it, is not where a login has to be to open again.
   */
  serverIs(started: LoginPlace, now: LoginPlace): void {
    this.#server = { started, now };
  }

  #assertServers(): void {
    if (!this.#server) return;
    const { started, now } = this.#server;
    const same =
      started.principalId === now.principalId &&
      samePath(started.dir, now.dir) &&
      samePath(started.keyFile, now.keyFile);
    if (same) return;
    const say = (at: LoginPlace) => `${at.dir} with the key ${at.keyFile} for ${at.principalId}`;
    throw new ProfileStoreError(
      "other_server",
      `this session was opened by a server that kept its logins in ${say(started)}; the server now uses ${say(now)}`,
    );
  }

  /** The key as it is now, or a new one for a folder that holds nothing. */
  #key(): Uint8Array {
    const { keyFile, dir, chosen } = this.#profiles;
    // Looked for before the key: a login is only written once its key is, so one seen here has a key by now.
    const [first] = this.#files.all();
    const key = readKey(keyFile);
    if (key) {
      const { opened, logins } = this.#tryKey(key);
      if (logins && !opened) throw this.#wrongKey();
      return key;
    }
    if (first !== undefined)
      throw new ProfileStoreError("key_missing", `${dir} holds logins, but their key is not in ${keyFile}`);
    if (chosen.keyFile)
      throw new ProfileStoreError(
        "key_missing",
        `${keyFile} is not there. Mount its disk, or make a new key: (umask 077; openssl rand -hex 32 > ${keyFile})`,
      );
    if (onDisk(keyFile, () => createKey(keyFile))) this.#createdKey = true;
    return this.#key();
  }

  /** Whether `key` opens any login in the folder, and whether there is one it should open. */
  #tryKey(key: Uint8Array): { opened: boolean; logins: boolean } {
    let logins = false;
    for (const login of this.#files.all()) {
      if (login?.revokedAtMs !== undefined) continue;
      if (login && opens(key, login)) return { opened: true, logins: true };
      logins = true;
    }
    return { opened: false, logins };
  }

  #wrongKey(): ProfileStoreError {
    const { dir, keyFile } = this.#profiles;
    return new ProfileStoreError(
      "key_wrong",
      `none of the logins in ${dir} opens with the key in ${keyFile}: it is not their key, or they are damaged`,
    );
  }

  /** Throws unless a server started now would open `login`. */
  #confirm(login: EncryptedProfileRecord, path: string): void {
    this.#assertServers();
    const { dir, keyFile } = this.#profiles;
    const key = readKey(keyFile);
    if (!key)
      throw new ProfileStoreError("key_missing", `${dir} holds logins, but their key is not in ${keyFile}`);
    if (opens(key, login)) return;
    if (!this.#tryKey(key).opened) throw this.#wrongKey();
    throw new ProfileStoreError(
      "login_damaged",
      `${path} does not open with the key in ${keyFile}, though others do; restore it, or remove it to start over`,
    );
  }
}
