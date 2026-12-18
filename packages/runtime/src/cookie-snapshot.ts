// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type { SessionCookieState } from "@belljar/contracts";

interface SqliteStatement {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): unknown;
}

interface SqliteDb {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

type BunSqliteCtor = new (
  path: string,
  opts?: { readonly?: boolean },
) => {
  run(sql: string, params?: unknown[]): unknown;
  prepare(sql: string): SqliteStatement;
  close(): void;
};

type NodeSqliteCtor = new (
  path: string,
  opts?: { readOnly?: boolean },
) => {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
};

const runtimeRequire = createRequire(import.meta.url);

/** Neither `bun:sqlite` nor `node:sqlite` loads (Node older than 22.5, or a runtime without SQLite). */
export class SqliteUnavailableError extends Error {
  constructor(cause: unknown) {
    super(`No SQLite runtime available: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = "SqliteUnavailableError";
  }
}

function loadSqlite<T>(mod: string): T {
  try {
    return runtimeRequire(mod) as T;
  } catch (error) {
    throw new SqliteUnavailableError(error);
  }
}

function openSqliteDb(target: string, readonly = false): SqliteDb {
  if ("Bun" in globalThis) {
    const bunMod = ["bun", "sqlite"].join(":");
    const { Database } = loadSqlite<{ Database: BunSqliteCtor }>(bunMod);
    const db = new Database(target, readonly ? { readonly: true } : undefined);
    return {
      exec: (sql) => {
        db.run(sql);
      },
      prepare: (sql) => db.prepare(sql),
      close: () => db.close(),
    };
  }
  const nodeMod = ["node", "sqlite"].join(":");
  const { DatabaseSync } = loadSqlite<{ DatabaseSync: NodeSqliteCtor }>(nodeMod);
  // Node rejects an explicit `undefined` options argument (ERR_INVALID_ARG_TYPE).
  const db = new DatabaseSync(target, { readOnly: readonly });
  return {
    exec: (sql) => db.exec(sql),
    prepare: (sql) => db.prepare(sql),
    close: () => db.close(),
  };
}

const WAL_FINGERPRINT_EXTS = ["", "-wal", "-shm"] as const;
const ROLLBACK_FINGERPRINT_EXTS = ["", "-journal"] as const;
const SQLITE_MAGIC = "SQLite format 3\0";
const BUSY_TIMEOUT_MS = 5_000;
const QUIESCENT_FALLBACK_ATTEMPTS = 5;
const CHROME_EPOCH_US = 11_644_473_600_000_000n;
const SESSION_BOOST_MS = 7 * 24 * 60 * 60 * 1000;

type RawSqlRow = {
  rowid: number;
  host_key: string;
  name: string;
  value: string;
  path: string;
  /** Selected as TEXT: Chrome's microsecond timestamps exceed 2^53 (Node throws, Bun rounds). */
  expires_utc: string | null;
  is_secure: number;
  is_httponly: number;
  samesite: number;
  is_persistent: number;
  encrypted_value: Uint8Array | null;
};

function isWalModeDatabase(dbPath: string): boolean {
  const fd = openSync(dbPath, "r");
  try {
    const header = Buffer.alloc(20);
    const read = readSync(fd, header, 0, 20, 0);
    if (read < 20) return false;
    if (header.subarray(0, 16).toString("latin1") !== SQLITE_MAGIC) return false;
    return header[18] === 2 && header[19] === 2;
  } finally {
    closeSync(fd);
  }
}

function toSqliteReadOnlyUri(filePath: string): string {
  const encoded = filePath.replace(/%/g, "%25").replace(/\?/g, "%3f").replace(/#/g, "%23");
  return `file:${encoded}?mode=ro`;
}

function fingerprintFiles(basePath: string, exts: readonly string[]): string {
  const parts: string[] = [];
  for (const ext of exts) {
    const full = `${basePath}${ext}`;
    if (!existsSync(full)) {
      parts.push(`${ext}:missing`);
      continue;
    }
    try {
      const st = statSync(full);
      const digest = createHash("sha256").update(readFileSync(full)).digest("hex");
      parts.push(`${ext}:${st.ino}:${st.size}:${digest}`);
    } catch {
      parts.push(`${ext}:changed:${Math.random()}`);
    }
  }
  return parts.join("\n");
}

function removeDbWithSidecars(dbPath: string): void {
  for (const ext of ["", "-wal", "-shm", "-journal"]) {
    rmSync(`${dbPath}${ext}`, { force: true });
  }
}

function verifySnapshotIntegrity(dstPath: string): void {
  const checkDb = openSqliteDb(dstPath, true);
  try {
    const row = checkDb.prepare("PRAGMA integrity_check(1)").get() as { integrity_check?: string } | null;
    if (row?.integrity_check !== "ok") {
      throw new Error(`SQLite integrity check failed: ${row?.integrity_check ?? "unknown"}`);
    }
  } finally {
    checkDb.close();
  }
}

function vacuumIntoCleanDb(srcTarget: string, dstCookies: string, readonly: boolean): void {
  removeDbWithSidecars(dstCookies);
  const db = openSqliteDb(srcTarget, readonly);
  try {
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    db.prepare("VACUUM INTO ?").run(dstCookies);
  } finally {
    db.close();
  }
  verifySnapshotIntegrity(dstCookies);
}

function tryQuiescentSnapshot(
  srcBase: string,
  dstCookies: string,
  stageDir: string,
  mode: "wal" | "rollback",
): boolean {
  const exts = mode === "wal" ? WAL_FINGERPRINT_EXTS : ROLLBACK_FINGERPRINT_EXTS;
  const copyExts = mode === "wal" ? (["", "-wal"] as const) : (["", "-journal"] as const);
  const stageCookies = join(stageDir, "Cookies");
  mkdirSync(stageDir, { recursive: true, mode: 0o700 });
  removeDbWithSidecars(stageCookies);
  try {
    const before = fingerprintFiles(srcBase, exts);
    try {
      for (const ext of copyExts) {
        const src = `${srcBase}${ext}`;
        if (!existsSync(src)) continue;
        if (ext === "-wal" && statSync(src).size === 0) continue;
        copyFileSync(src, `${stageCookies}${ext}`);
      }
    } catch {
      return false;
    }
    const after = fingerprintFiles(srcBase, exts);
    if (before !== after) return false;
    try {
      vacuumIntoCleanDb(stageCookies, dstCookies, false);
    } catch (error) {
      if (error instanceof SqliteUnavailableError) throw error;
      return false;
    }
    return true;
  } finally {
    removeDbWithSidecars(stageCookies);
  }
}

export function snapshotChromeProfileCookies(params: {
  srcUserData: string;
  srcBase: string;
  tempUserDataDir: string;
  dstCookies: string;
  stageDir: string;
}): void {
  mkdirSync(dirname(params.dstCookies), { recursive: true, mode: 0o700 });
  const localState = join(params.srcUserData, "Local State");
  if (existsSync(localState)) copyFileSync(localState, join(params.tempUserDataDir, "Local State"));
  snapshotSqliteDatabase(params.srcBase, params.dstCookies, params.stageDir);
}

/**
 * Produces a single-file, transactionally consistent SQLite snapshot of `srcBase` at `dstCookies`.
 * Preserves the byte-identical source directory invariant for quiescent profiles (including WAL
 * profiles and read-only directories) while coordinating safely via SQLite's online read-only
 * `VACUUM INTO` when a live Chrome/SQLite writer is concurrently committing or checkpointing.
 */
export function snapshotSqliteDatabase(srcBase: string, dstCookies: string, stageDir: string): void {
  if (!isWalModeDatabase(srcBase)) {
    try {
      vacuumIntoCleanDb(toSqliteReadOnlyUri(srcBase), dstCookies, true);
      return;
    } catch (onlineErr) {
      if (onlineErr instanceof SqliteUnavailableError) throw onlineErr;
      for (let i = 0; i < QUIESCENT_FALLBACK_ATTEMPTS; i++) {
        if (tryQuiescentSnapshot(srcBase, dstCookies, stageDir, "rollback")) return;
      }
      throw onlineErr;
    }
  }

  if (tryQuiescentSnapshot(srcBase, dstCookies, stageDir, "wal")) {
    return;
  }

  try {
    vacuumIntoCleanDb(toSqliteReadOnlyUri(srcBase), dstCookies, true);
    return;
  } catch (onlineErr) {
    if (onlineErr instanceof SqliteUnavailableError) throw onlineErr;
    for (let i = 0; i < QUIESCENT_FALLBACK_ATTEMPTS; i++) {
      if (tryQuiescentSnapshot(srcBase, dstCookies, stageDir, "wal")) return;
    }
    throw onlineErr;
  }
}

const sqlSameSite = (raw: number): "Strict" | "Lax" | "None" | undefined =>
  raw === 0 ? "None" : raw === 1 ? "Lax" : raw === 2 ? "Strict" : undefined;

/** Integer text parses exactly; a REAL-typed legacy value truncates like the old numeric read did. */
const chromeUtc = (text: string | null): bigint => {
  if (text && /^-?\d+$/.test(text)) return BigInt(text);
  const n = Number(text ?? 0);
  return Number.isFinite(n) ? BigInt(Math.trunc(n)) : 0n;
};

const chromeUtcToSec = (us: bigint): number | undefined => {
  const diff = us - CHROME_EPOCH_US;
  return diff > 0n ? Number(diff) / 1_000_000 : undefined;
};

/** Inspects a temporary Cookies SQLite snapshot, extracts plaintext rows, and prunes/boosts for Chrome CDP decrypt. */
export function prepareCookiesDb(params: {
  tempCookiesPath: string;
  matchesDomain: (hostKey: string) => boolean;
  exactRowKey: (domain: string, path: string, name: string) => string;
  nowMs: number;
}) {
  let db: SqliteDb | undefined;
  try {
    db = openSqliteDb(params.tempCookiesPath);
    const cols = new Set(
      (db.prepare("PRAGMA table_info(cookies)").all() as Array<{ name: string }>).map((x) => x.name),
    );
    if (!cols.has("host_key") || !cols.has("name") || !cols.has("path")) {
      throw new Error("Chrome Cookies table missing required columns");
    }
    const col = (name: string, fallback: string) => (cols.has(name) ? name : `${fallback} AS ${name}`);
    const sql = `rowid, host_key, name, ${col("value", "''")}, path, ${cols.has("expires_utc") ? "CAST(expires_utc AS TEXT) AS expires_utc" : "'0' AS expires_utc"}, ${col("is_secure", "0")}, ${col("is_httponly", "0")}, ${col("samesite", "-1")}, ${col("is_persistent", "1")}, ${col("encrypted_value", "NULL")}`;
    const rows = db.prepare(`SELECT ${sql} FROM cookies`).all() as RawSqlRow[];
    const nowUs = BigInt(params.nowMs) * 1000n + CHROME_EPOCH_US;
    // Bound as a BigInt so neither runtime rounds the 64-bit value.
    const boostUs = BigInt(params.nowMs + SESSION_BOOST_MS) * 1000n + CHROME_EPOCH_US;
    const deleteIds: number[] = [];
    const boostIds: number[] = [];
    const encryptedRowKeys = new Set<string>();
    const sessionRowKeys = new Set<string>();
    const plaintextCookies: SessionCookieState[] = [];
    let filteredOutCount = 0;
    let expiredCount = 0;

    for (const row of rows) {
      if (!params.matchesDomain(row.host_key)) {
        filteredOutCount += 1;
        deleteIds.push(row.rowid);
        continue;
      }
      const expBig = chromeUtc(row.expires_utc);
      const isSession = row.is_persistent === 0 || expBig <= 0n;
      if (!isSession && expBig <= nowUs) {
        expiredCount += 1;
        deleteIds.push(row.rowid);
        continue;
      }
      const rowKey = params.exactRowKey(row.host_key, row.path, row.name);
      if (isSession) {
        sessionRowKeys.add(rowKey);
        boostIds.push(row.rowid);
      }
      if (row.encrypted_value && row.encrypted_value.byteLength > 0) {
        encryptedRowKeys.add(rowKey);
      } else {
        const sameSite = sqlSameSite(row.samesite);
        const expires = isSession ? undefined : chromeUtcToSec(expBig);
        const cookie: SessionCookieState = {
          name: row.name,
          value: row.value ?? "",
          domain: row.host_key,
          path: row.path || "/",
          httpOnly: Boolean(row.is_httponly),
          secure: Boolean(row.is_secure),
        };
        if (expires !== undefined) cookie.expires = expires;
        if (sameSite) cookie.sameSite = sameSite;
        plaintextCookies.push(cookie);
      }
    }
    if (encryptedRowKeys.size > 0) {
      const delStmt = db.prepare("DELETE FROM cookies WHERE rowid = ?");
      for (const id of deleteIds) delStmt.run(id);
      const boostSql = cols.has("is_persistent")
        ? "UPDATE cookies SET is_persistent = 1, expires_utc = ? WHERE rowid = ?"
        : "UPDATE cookies SET expires_utc = ? WHERE rowid = ?";
      const boostStmt = db.prepare(boostSql);
      for (const id of boostIds) boostStmt.run(boostUs, id);
    }
    return { plaintextCookies, encryptedRowKeys, sessionRowKeys, filteredOutCount, expiredCount };
  } finally {
    db?.close();
  }
}
