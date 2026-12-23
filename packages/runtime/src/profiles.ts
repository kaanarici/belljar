// SPDX-License-Identifier: Apache-2.0
// Saved cookies and storage, sealed for one principal and one list of origins.
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { EncryptedProfileMetadata, EncryptedProfileRecord, ProfileBundleData } from "@belljar/contracts";
import { BelljarError, defined, isPlainObject, messageOf, moveToFree } from "@belljar/contracts";

export type ProfileAuthErrorReason =
  | "invalid_key"
  | "unknown_key_id"
  | "aad_or_tag_mismatch"
  | "tenant_mismatch"
  | "profile_expired"
  | "profile_revoked"
  | "invalid_ciphertext";

export class ProfileAuthError extends BelljarError {
  readonly code = "PROFILE_AUTH_FAILED";
  constructor(
    readonly reason: ProfileAuthErrorReason,
    readonly profileId: string,
    detail = "",
  ) {
    super(`Encrypted profile auth failed (${reason}) for profile ${profileId}${detail && `: ${detail}`}`);
    this.name = "ProfileAuthError";
  }
}

/** Nothing was saved. The message is for whoever asked. */
export class ProfileRefusedError extends BelljarError {
  readonly code = "PROFILE_REFUSED";
  constructor(
    readonly reason: "invalid_origin" | "no_page" | "empty" | "version_conflict",
    detail: string,
  ) {
    super(detail);
    this.name = "ProfileRefusedError";
  }
}

export class ProfileVersionConflictError extends ProfileRefusedError {
  constructor(
    readonly principalId: string,
    readonly profileId: string,
    readonly expectedVersion: number,
    readonly actualVersion: number,
  ) {
    super(
      "version_conflict",
      `Nothing was saved: "${profileId}" is at version ${actualVersion}, not ${expectedVersion}. Somebody saved it meanwhile`,
    );
    this.name = "ProfileVersionConflictError";
  }
}

/** The folder of saved logins or its key cannot be used. The message is for whoever runs this machine. */
export class ProfileStoreError extends BelljarError {
  readonly code = "PROFILE_STORE_FAILED";
  constructor(
    readonly reason:
      | "folder_missing"
      | "key_missing"
      | "key_damaged"
      | "key_wrong"
      | "login_damaged"
      | "storage_failed",
    detail: string,
    options?: ErrorOptions,
  ) {
    super(`Saved logins (${reason}): ${detail}`, options);
    this.name = "ProfileStoreError";
  }
}

export interface SaveProfileParams {
  principalId: string;
  profileId: string;
  data: ProfileBundleData;
  allowedOrigins: readonly string[];
  /** 0 for a profile that must not exist yet. */
  expectedVersion?: number;
  ttlMs?: number;
  expiresAtMs?: number;
  nowMs?: number;
}
export interface LoadProfileParams {
  principalId: string;
  profileId: string;
  /** Must be the origins it was saved for. */
  allowedOrigins?: readonly string[];
  nowMs?: number;
}
export interface LoadedProfile {
  metadata: EncryptedProfileMetadata;
  data: ProfileBundleData;
}

export interface ProfileStorage {
  get(key: string): EncryptedProfileRecord | null;
  /** Replaces version `expectedVersion`, or throws `ProfileVersionConflictError` when that is not the latest. */
  put(key: string, record: EncryptedProfileRecord, expectedVersion?: number): void;
  delete(key: string): boolean;
}
export type AsyncProfileStorage = {
  [K in keyof ProfileStorage]: (
    ...args: Parameters<ProfileStorage[K]>
  ) => Promise<ReturnType<ProfileStorage[K]>>;
};

export function assertLatest(
  record: EncryptedProfileRecord,
  expected: number | undefined,
  actual: number,
): void {
  if (expected !== undefined && expected !== actual)
    throw new ProfileVersionConflictError(record.principalId, record.profileId, expected, actual);
}

export class MemoryProfileStorage implements ProfileStorage {
  readonly #records = new Map<string, EncryptedProfileRecord>();

  get = (key: string): EncryptedProfileRecord | null => structuredClone(this.#records.get(key)) ?? null;
  put(key: string, record: EncryptedProfileRecord, expectedVersion?: number): void {
    assertLatest(record, expectedVersion, this.#records.get(key)?.version ?? 0);
    this.#records.set(key, structuredClone(record));
  }
  delete = (key: string): boolean => this.#records.delete(key);
}

/** Runs `work` on a file or a folder, which the error names when the disk says no. */
export function onDisk<T>(path: string, work: () => T): T {
  try {
    return work();
  } catch (error) {
    if (error instanceof BelljarError) throw error;
    throw new ProfileStoreError("storage_failed", `${path}: ${messageOf(error)}`, { cause: error });
  }
}

/** Writes a new private file, and returns once the disk has it. */
export function writeThrough(path: string, text: string): void {
  const file = openSync(path, "wx", 0o600);
  try {
    writeFileSync(file, text);
    fsyncSync(file);
  } finally {
    closeSync(file);
  }
}

/** Undefined when there is no such file, null when it holds no login. */
function readLogin(path: string): EncryptedProfileRecord | null | undefined {
  if (!existsSync(path)) return undefined;
  const text = readFileSync(path, "utf8");
  try {
    const login = JSON.parse(text);
    const texts = ["principalId", "profileId", "keyId", "iv", "authTag", "ciphertext"];
    const isWhole =
      isPlainObject(login) &&
      texts.every((field) => typeof login[field] === "string") &&
      Number.isInteger(login.version) &&
      Array.isArray(login.allowedOrigins);
    return isWhole ? (login as unknown as EncryptedProfileRecord) : null;
  } catch {
    return null;
  }
}

export interface FileProfileStorageOptions {
  /** Somebody chose the folder. When it is not there its disk is probably missing too, so none is made. */
  readonly mustExist?: boolean;
  /** Throws unless this login opens. Asked of every one that is read, and of a new one before it counts. */
  readonly confirm?: (login: EncryptedProfileRecord, path: string) => void;
}

/** One file per login and version. A version is written once, so of two writers one loses. */
export class FileProfileStorage implements ProfileStorage {
  constructor(
    readonly directory: string,
    private readonly options: FileProfileStorageOptions = {},
  ) {}

  /** Every version there is, the latest first. */
  #files() {
    const { directory } = this;
    if (!existsSync(directory)) {
      if (!this.options.mustExist) return [];
      const why = "If it holds logins, its disk is not mounted. If it is new, create it first.";
      throw new ProfileStoreError("folder_missing", `${directory} is not there. ${why}`);
    }
    return readdirSync(directory)
      .flatMap((name) => {
        const [, login = "", version] = /^(.+)\.(\d+)\.json$/.exec(name) ?? [];
        return version ? { login, version: Number(version), path: join(directory, name) } : [];
      })
      .sort((a, b) => b.version - a.version);
  }
  #versions = (key: string) => this.#files().filter(({ login }) => login === encodeURIComponent(key));

  /** Null for nothing at all. One that cannot be read or opened must not pass for that. */
  get(key: string): EncryptedProfileRecord | null {
    return onDisk(this.directory, () => {
      for (;;) {
        const [latest] = this.#versions(key);
        if (!latest) return null;
        const { path } = latest;
        const login = readLogin(path);
        // A newer one has just taken its place.
        if (login === undefined) continue;
        if (!login)
          throw new ProfileStoreError(
            "login_damaged",
            `${path} is damaged; restore it, or remove it to start over`,
          );
        if (login.revokedAtMs === undefined) this.options.confirm?.(login, path);
        return login;
      }
    });
  }

  /** The latest version of every login, null for a damaged one. */
  *all(): Generator<EncryptedProfileRecord | null, void> {
    const files = onDisk(this.directory, () => this.#files());
    // The latest is written last, so it stays.
    for (const path of new Map(files.reverse().map((file) => [file.login, file.path])).values()) {
      const login = onDisk(path, () => readLogin(path));
      if (login !== undefined) yield login;
    }
  }

  put(key: string, record: EncryptedProfileRecord, expectedVersion?: number): void {
    const { directory, options } = this;
    onDisk(directory, () => {
      assertLatest(record, expectedVersion, this.#versions(key)[0]?.version ?? 0);
      if (!options.mustExist) mkdirSync(directory, { recursive: true, mode: 0o700 });
      const draft = join(directory, `.tmp-${randomUUID()}`);
      const path = join(directory, `${encodeURIComponent(key)}.${record.version}.json`);
      try {
        writeThrough(draft, JSON.stringify(record));
        // As it lies on the disk, and before it takes the place of an earlier one.
        const kept = readLogin(draft);
        if (!kept)
          throw new ProfileStoreError("storage_failed", `${draft} does not read back as it was written`);
        if (kept.revokedAtMs === undefined) options.confirm?.(kept, path);
        moveToFree(draft, path);
      } catch (error) {
        if ((error as { code?: string }).code !== "EEXIST") throw error;
        assertLatest(record, record.version - 1, this.#versions(key)[0]?.version ?? 0);
      } finally {
        rmSync(draft, { force: true });
      }
      const [latest, ...older] = this.#versions(key);
      if (latest && latest.version > record.version) {
        rmSync(path, { force: true });
        assertLatest(record, record.version - 1, latest.version);
      }
      for (const old of older) rmSync(old.path, { force: true });
    });
  }

  delete(key: string): boolean {
    return onDisk(this.directory, () => {
      const versions = this.#versions(key);
      for (const { path } of versions) rmSync(path, { force: true });
      return versions.length > 0;
    });
  }
}

/** Whose saved logins these are when nobody says: the user of this machine. A daemon's API key has the same name. */
export const LOCAL_PRINCIPAL = "local-user";

export const generateProfileMasterKey = (): Uint8Array => new Uint8Array(randomBytes(32));

/** Each principal has its own names, so nobody can see or guess at another's profiles. */
export const profileStorageKey = (principalId: string, profileId: string): string =>
  `${createHash("sha256").update(principalId).digest("hex").slice(0, 32)}:${profileId}`;

/** The origins of full addresses. Cookies are looked up by these, so with anything else there would be none. */
export function normalizeAllowedOrigins(origins: readonly string[]): string[] {
  const named = origins.map((raw) => {
    const url = URL.parse(raw.trim());
    if (url && /^https?:$/.test(url.protocol) && !url.hostname.includes("*")) return url.origin;
    throw new ProfileRefusedError(
      "invalid_origin",
      `The allowed origin ${JSON.stringify(raw)} is not a full address such as https://example.com or http://127.0.0.1:8080.`,
    );
  });
  return [...new Set(named)].sort();
}

const toMetadata = ({ iv: _iv, authTag: _tag, ciphertext: _data, ...metadata }: EncryptedProfileRecord) =>
  metadata satisfies EncryptedProfileMetadata;

type Named = Pick<EncryptedProfileRecord, "principalId" | "profileId" | "version" | "allowedOrigins">;
const aadOf = ({ principalId, profileId, version, allowedOrigins }: Named) =>
  Buffer.from([principalId, profileId, version, [...allowedOrigins].sort().join(",")].join("|"));

/**
 * What a record holds. It is sealed to its principal, id, version and origins, so one that was moved or edited does
 * not open, and neither does one asked for under another name.
 */
export function unseal(
  record: EncryptedProfileRecord,
  key: Uint8Array,
  as: Omit<Named, "version"> = record,
): ProfileBundleData {
  const { version, iv, authTag, ciphertext } = record;
  const cipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64"));
  cipher.setAAD(aadOf({ ...as, version })).setAuthTag(Buffer.from(authTag, "base64"));
  const plain = Buffer.concat([cipher.update(Buffer.from(ciphertext, "base64")), cipher.final()]);
  return JSON.parse(plain.toString());
}

type MasterKey = Uint8Array | (() => Uint8Array);

export interface EncryptedProfileStoreOptions {
  /** Whoever asks for a login also runs this machine, and may hear where its files are. */
  isCallers?: boolean;
  /** 32 bytes, or what returns them each time they are needed. */
  masterKey?: MasterKey;
  keyId?: string;
  /** Keys that older profiles may still be sealed with. */
  keys?: Record<string, MasterKey>;
  activeKeyId?: string;
  /** Default: in memory. */
  storage?: ProfileStorage | AsyncProfileStorage;
}

export class EncryptedProfileStore {
  readonly #keys = new Map<string, MasterKey>();
  readonly #storage: ProfileStorage | AsyncProfileStorage;
  #activeKeyId = "";
  readonly isCallers: boolean;

  constructor({
    masterKey,
    keyId = "default",
    keys = {},
    activeKeyId,
    storage,
    isCallers = false,
  }: EncryptedProfileStoreOptions) {
    this.isCallers = isCallers;
    this.#storage = storage ?? new MemoryProfileStorage();
    for (const [id, key] of Object.entries(keys)) this.rotateKey(id, key);
    if (masterKey) this.rotateKey(keyId, masterKey);
    this.#activeKeyId = activeKeyId ?? this.#activeKeyId;
    if (!this.#keys.has(this.#activeKeyId))
      throw new ProfileAuthError("invalid_key", "store", "at least one 32-byte master key is required");
  }

  rotateKey(keyId: string, masterKey: MasterKey): void {
    if (typeof masterKey !== "function" && masterKey.byteLength !== 32)
      throw new ProfileAuthError("invalid_key", keyId, `AES-256-GCM key "${keyId}" must be exactly 32 bytes`);
    this.#keys.set(keyId, typeof masterKey === "function" ? masterKey : Buffer.from(masterKey));
    this.#activeKeyId = keyId;
  }
  #key(keyId: string, profileId: string): Uint8Array {
    const key = this.#keys.get(keyId);
    if (!key) throw new ProfileAuthError("unknown_key_id", profileId);
    return typeof key === "function" ? key() : key;
  }

  /** What the login that is to be replaced holds. If it does not open, replacing it would lose it for good. */
  #replaced(record: EncryptedProfileRecord): ProfileBundleData {
    try {
      return unseal(record, this.#key(record.keyId, record.profileId));
    } catch (error) {
      if (error instanceof ProfileStoreError) throw error;
      throw new ProfileStoreError(
        "login_damaged",
        `the login saved as "${record.profileId}" does not open with this key, so it was not replaced`,
        { cause: error },
      );
    }
  }

  #seal(params: SaveProfileParams, existing: EncryptedProfileRecord | null): EncryptedProfileRecord {
    const { principalId, profileId, nowMs = Date.now(), ttlMs, expectedVersion, data } = params;
    if (existing?.revokedAtMs !== undefined)
      throw new ProfileAuthError("profile_revoked", profileId, "cannot overwrite a revoked profile");
    const replaced = existing && this.#replaced(existing);
    const hasCookies = data.cookies.length > 0;
    if (!hasCookies && replaced?.cookies.length)
      throw new ProfileRefusedError(
        "empty",
        `Nothing was saved: the session has no cookies for these origins. The login saved as "${profileId}" has some and was kept.`,
      );
    const stored = data.origins.flatMap((one) => [one.localStorage, one.sessionStorage, one.indexedDb]);
    if (!hasCookies && !stored.some((kept) => Object.keys(kept ?? {}).length))
      throw new ProfileRefusedError(
        "empty",
        "Nothing was saved: there are no cookies and no storage for these origins. Sign in first, and check the origins.",
      );
    const version = (existing?.version ?? 0) + 1;
    const keyId = this.#activeKeyId;
    const metadata = defined({
      principalId,
      profileId,
      version,
      keyId,
      algorithm: "aes-256-gcm",
      allowedOrigins: normalizeAllowedOrigins(params.allowedOrigins),
      createdAtMs: existing?.createdAtMs ?? nowMs,
      updatedAtMs: nowMs,
      expiresAtMs: params.expiresAtMs ?? (ttlMs === undefined ? undefined : nowMs + ttlMs),
    } as const);
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.#key(keyId, profileId), iv).setAAD(aadOf(metadata));
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(data)), cipher.final()]);
    const record = {
      ...metadata,
      iv: iv.toString("base64"),
      authTag: cipher.getAuthTag().toString("base64"),
      ciphertext: ciphertext.toString("base64"),
    };
    assertLatest(record, expectedVersion, version - 1);
    return record;
  }

  #open(record: EncryptedProfileRecord | null, params: LoadProfileParams): LoadedProfile | null {
    if (!record) return null;
    const { principalId, profileId, nowMs = Date.now() } = params;
    const allowedOrigins = params.allowedOrigins
      ? normalizeAllowedOrigins(params.allowedOrigins)
      : record.allowedOrigins;
    const refuse = (reason: ProfileAuthErrorReason) => new ProfileAuthError(reason, profileId);
    if (record.revokedAtMs !== undefined) throw refuse("profile_revoked");
    if (record.expiresAtMs !== undefined && nowMs > record.expiresAtMs) throw refuse("profile_expired");
    const key = this.#key(record.keyId, profileId);
    try {
      const data = unseal(record, key, { principalId, profileId, allowedOrigins });
      return { metadata: toMetadata(record), data };
    } catch {
      throw refuse("aad_or_tag_mismatch");
    }
  }

  get #local(): ProfileStorage {
    return this.#storage as ProfileStorage;
  }

  save(params: SaveProfileParams): EncryptedProfileMetadata {
    const key = profileStorageKey(params.principalId, params.profileId);
    const record = this.#seal(params, this.#local.get(key));
    this.#local.put(key, record, record.version - 1);
    return toMetadata(record);
  }
  async saveAsync(params: SaveProfileParams): Promise<EncryptedProfileMetadata> {
    const key = profileStorageKey(params.principalId, params.profileId);
    const record = this.#seal(params, await this.#storage.get(key));
    await this.#storage.put(key, record, record.version - 1);
    return toMetadata(record);
  }

  /** Null for no such profile, and for another principal's. */
  load = (params: LoadProfileParams): LoadedProfile | null =>
    this.#open(this.getEncryptedRecord(params.principalId, params.profileId), params);
  loadAsync = async (params: LoadProfileParams): Promise<LoadedProfile | null> =>
    this.#open(await this.#storage.get(profileStorageKey(params.principalId, params.profileId)), params);

  getEncryptedRecord = (principalId: string, profileId: string): EncryptedProfileRecord | null =>
    this.#local.get(profileStorageKey(principalId, profileId));
  getMetadata(principalId: string, profileId: string): EncryptedProfileMetadata | null {
    const record = this.getEncryptedRecord(principalId, profileId);
    return record && toMetadata(record);
  }

  /** Wipes the contents and keeps the name taken. */
  revoke(principalId: string, profileId: string, nowMs = Date.now()): boolean {
    const record = this.getEncryptedRecord(principalId, profileId);
    if (!record) return false;
    const { version, revokedAtMs = nowMs } = record;
    const wiped = {
      ...record,
      version: version + 1,
      iv: "",
      authTag: "",
      ciphertext: "",
      revokedAtMs,
      updatedAtMs: nowMs,
    };
    this.#local.put(profileStorageKey(principalId, profileId), wiped, version);
    return true;
  }

  delete = (principalId: string, profileId: string): boolean =>
    this.#local.delete(profileStorageKey(principalId, profileId));
}
