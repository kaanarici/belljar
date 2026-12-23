// SPDX-License-Identifier: Apache-2.0
// Where a machine keeps its saved logins and the key that seals them. The SDK, the shell, MCP and the daemon share
// them. A login is only called saved when one that is started at that moment, with the same settings, would open it.
// So the key and the folder are looked at as they lie on the disk each time, and nothing is remembered.
import { createHash, randomUUID } from "node:crypto";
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
import type { EncryptedProfileRecord } from "@belljar/contracts";
import {
  EncryptedProfileStore,
  FileProfileStorage,
  generateProfileMasterKey,
  onDisk,
  ProfileStoreError,
  unseal,
  writeThrough,
} from "./profiles.ts";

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
      const entry = lstatSync(keyFile, { throwIfNoEntry: false });
      if (!entry) return undefined;
      // Somebody has made it in the meantime.
      if (!entry.isSymbolicLink()) continue;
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
    // Node has no other way to wait here.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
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
  readonly #chosenKeyFile?: string;
  readonly #ownKey?: Uint8Array;

  /**
   * What somebody chose, here or with `BELLJAR_PROFILE_DIR` and `BELLJAR_PROFILE_KEY_FILE`, has to be there. If it is
   * not, its disk is probably not mounted, and what is saved in its place would be out of sight as soon as it is.
   * `BELLJAR_PROFILE_KEY` is the key itself, for when there is to be no file of it.
   */
  constructor(private readonly given: Partial<LoginPlace> & { readonly isCallers?: boolean } = {}) {
    const from = (name: string) => process.env[name]?.trim() || undefined;
    const dir = given.dir ?? from("BELLJAR_PROFILE_DIR");
    this.dir = resolve(dir ?? join(from("BELLJAR_HOME") ?? join(homedir(), ".belljar"), "profiles"));
    this.#chosenKeyFile = given.keyFile ?? from("BELLJAR_PROFILE_KEY_FILE");
    const key = this.#chosenKeyFile === undefined ? from("BELLJAR_PROFILE_KEY") : undefined;
    this.#ownKey = key === undefined ? undefined : parseKey(Buffer.from(key));
    if (key !== undefined && !this.#ownKey)
      throw new ProfileStoreError("key_damaged", "BELLJAR_PROFILE_KEY is not 32 bytes in hex or base64");
    this.keyFile = this.#ownKey
      ? // Tells one key from another, and nothing about it.
        `BELLJAR_PROFILE_KEY (${createHash("sha256").update(this.#ownKey).digest("hex").slice(0, 12)})`
      : resolve(this.#chosenKeyFile ?? join(this.dir, "master.key"));
    this.#files = new FileProfileStorage(this.dir, {
      mustExist: dir !== undefined,
      confirm: (login, path) => this.#confirm(login, path),
    });
  }

  /** Writes nothing before a login is saved. */
  get store(): EncryptedProfileStore {
    return new EncryptedProfileStore({
      masterKey: () => this.#key(),
      storage: this.#files,
      isCallers: this.given.isCallers,
    });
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
    const key = this.#ownKey ?? readKey(keyFile);
    if (key && this.#fits(key) === false) throw this.#wrongKey();
    if (key) return key;
    if (!isEmpty) throw this.#missingKey();
    if (this.#chosenKeyFile !== undefined)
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
    const key = this.#ownKey ?? readKey(this.keyFile);
    if (!key) throw this.#missingKey();
    if (opens(login, key)) return;
    if (!this.#fits(key)) throw this.#wrongKey();
    throw new ProfileStoreError(
      "login_damaged",
      `${path} does not open with the key in ${this.keyFile}, though others do; restore it, or remove it to start over`,
    );
  }
}
