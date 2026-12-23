// SPDX-License-Identifier: Apache-2.0
// One SQL handle for everything servers remember. SQLite and Postgres run the same statements: times are
// DOUBLE PRECISION because Postgres hands BIGINT back as text.
import { closeSync, mkdirSync, openSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { ignored } from "./process.ts";

export type Db = Bun.SQL;

const log = ignored("db");
const RETRY_MS = 1_000;

const isPostgres = (db: Db) => db.options.adapter === "postgres";

/** Runs `work` while no other process writes. It must check first and write last: SQLite keeps what it wrote. */
export async function exclusively<T>(db: Db, work: (tx: Db) => Promise<T>): Promise<T> {
  if (isPostgres(db))
    return db.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(1885693294)`;
      return work(tx as unknown as Db);
    });
  // Bun has one SQLite connection, so whatever else runs meanwhile is part of this transaction. Rolling it
  // back would undo that too, although its callers were told it is done.
  const attempt = async (tx: unknown) => {
    try {
      return { value: await work(tx as Db) };
    } catch (error) {
      return { error };
    }
  };
  const done = await db.begin("immediate", attempt);
  if ("error" in done) throw done.error;
  return done.value;
}

/**
 * Files open in this process. Two connections of one process to one file would each wait, holding up the
 * thread, for a lock that the other cannot give back meanwhile.
 */
const files = new Map<string, { readonly db: Db; users: number }>();

function connect(location: string): Db {
  // A database that is down must fail a request in seconds, not hold it for Bun's 30.
  if (/^postgres(ql)?:/.test(location)) return new Bun.SQL(location, { connectionTimeout: 3 });
  if (location === ":memory:") return new Bun.SQL({ adapter: "sqlite", filename: location });
  const filename = resolve(location);
  let file = files.get(filename);
  if (!file) {
    mkdirSync(dirname(filename), { recursive: true, mode: 0o700 });
    closeSync(openSync(filename, "a", 0o600));
    file = { db: new Bun.SQL({ adapter: "sqlite", filename }), users: 0 };
    files.set(filename, file);
  }
  file.users += 1;
  return file.db;
}

/** Opens `:memory:`, a file only its owner can read, or a `postgres://` URL, and makes sure `tables` exist. */
export async function openDb(location: string, tables: readonly string[]): Promise<Db> {
  const db = connect(location);
  try {
    if (!isPostgres(db)) {
      await db.unsafe("PRAGMA busy_timeout = 5000");
      await db.unsafe("PRAGMA journal_mode = WAL");
    }
    await exclusively(db, async (tx) => {
      for (const table of tables) await tx.unsafe(table);
    });
    return db;
  } catch (error) {
    await closeDb(db).catch(log);
    throw error;
  }
}

/** Wrong tables, a wrong password or no such database: waiting does not help. */
const isFinal = (error: unknown) => /^(?:42|28|3D)/.test(String((error as { errno?: unknown }).errno));

/** As `openDb`, but a Postgres that does not answer yet is asked again until it does, or until `signal`. */
export async function openDbOnceUp(location: string, tables: readonly string[], signal: AbortSignal) {
  for (;;) {
    try {
      return await openDb(location, tables);
    } catch (error) {
      if (!/^postgres(ql)?:/.test(location) || isFinal(error) || signal.aborted) throw error;
      log(error);
      await delay(RETRY_MS, undefined, { signal });
    }
  }
}

/** Closes what `openDb` gave, once nobody else in this process uses it. */
export async function closeDb(db: Db): Promise<void> {
  for (const [filename, file] of files) {
    if (file.db !== db) continue;
    file.users -= 1;
    if (file.users > 0) return;
    files.delete(filename);
  }
  await db.close();
}
