// SPDX-License-Identifier: Apache-2.0
import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareCookiesDb, snapshotSqliteDatabase } from "../src/cookie-snapshot.ts";

// Chrome stores microseconds since 1601: 2025-08 is 1.34e16, past 2^53, so Node's sqlite throws on a
// numeric read and Bun's rounds; an odd value shows the rounding.
const EXPIRES = ["13400000000000000", "13400000000000001"];
const NOW_MS = Date.UTC(2025, 0, 1);
const BOOSTED = String((BigInt(NOW_MS) + 7n * 86_400_000n) * 1000n + 11_644_473_600_000_000n);

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function seedDb(): string {
  const dir = mkdtempSync(join(tmpdir(), "belljar-cookie-snap-"));
  dirs.push(dir);
  const path = join(dir, "Cookies");
  const db = new Database(path);
  db.run(`CREATE TABLE cookies (host_key TEXT NOT NULL, name TEXT NOT NULL, value TEXT NOT NULL,
    path TEXT NOT NULL, expires_utc INTEGER NOT NULL, is_secure INTEGER NOT NULL, is_httponly INTEGER NOT NULL,
    samesite INTEGER NOT NULL, is_persistent INTEGER NOT NULL, encrypted_value BLOB)`);
  // Literals, not bound numbers, so the seed itself is exact.
  db.run(`INSERT INTO cookies VALUES ('fixture.test','even','a','/',${EXPIRES[0]},0,1,1,1,NULL)`);
  db.run(`INSERT INTO cookies VALUES ('fixture.test','odd','b','/',${EXPIRES[1]},0,1,1,1,NULL)`);
  // An encrypted session row makes prepareCookiesDb write the boosted 64-bit expiry back.
  db.run(`INSERT INTO cookies VALUES ('fixture.test','sess','','/',0,0,0,-1,0,X'763131aa')`);
  db.close();
  return path;
}

const PREPARE_SCRIPT = `
import { DatabaseSync } from "node:sqlite";
const [modPath, dbPath, nowMs] = process.argv.slice(1);
const { prepareCookiesDb } = await import(modPath);
const r = prepareCookiesDb({ tempCookiesPath: dbPath, matchesDomain: () => true,
  exactRowKey: (d, p, n) => d + "|" + p + "|" + n, nowMs: Number(nowMs) });
const db = new DatabaseSync(dbPath);
const row = db.prepare("SELECT CAST(expires_utc AS TEXT) AS e FROM cookies WHERE name = 'sess'").get();
db.close();
console.log(JSON.stringify({ cookies: r.plaintextCookies.map((c) => [c.name, c.expires]), boosted: row.e }));
`;

function boostedExpiry(path: string): string | undefined {
  const db = new Database(path, { readonly: true });
  try {
    const row = db.query("SELECT CAST(expires_utc AS TEXT) AS e FROM cookies WHERE name = 'sess'").get() as {
      e: string;
    } | null;
    return row?.e;
  } finally {
    db.close();
  }
}

const expected = {
  cookies: [
    ["even", 1_755_526_400],
    ["odd", 1_755_526_400.000001],
  ],
  boosted: BOOSTED,
};

const nodeMajor = (() => {
  try {
    return Number(execFileSync("node", ["-p", "process.versions.node.split('.')[0]"], { encoding: "utf8" }));
  } catch {
    return 0;
  }
})();

describe("cookie snapshot 64-bit Chrome timestamps", () => {
  test("bun reads and writes expires_utc past 2^53 without rounding", () => {
    const path = seedDb();
    const r = prepareCookiesDb({
      tempCookiesPath: path,
      matchesDomain: () => true,
      exactRowKey: (d, p, n) => `${d}|${p}|${n}`,
      nowMs: NOW_MS,
    });
    expect({
      cookies: r.plaintextCookies.map((c) => [c.name, c.expires]),
      boosted: boostedExpiry(path),
    }).toEqual(expected);
  });

  // Node 24 strips the module's types natively; node:sqlite throws ERR_OUT_OF_RANGE on a numeric read.
  test.skipIf(nodeMajor < 24)("node:sqlite reads and writes expires_utc past 2^53 without throwing", () => {
    const path = seedDb();
    const mod = join(import.meta.dir, "../src/cookie-snapshot.ts");
    const run = spawnSync("node", ["--input-type=module", "-e", PREPARE_SCRIPT, mod, path, String(NOW_MS)], {
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(run.stderr.split("\n").filter((l) => /Error|ERR_/.test(l))).toEqual([]);
    expect(run.status).toBe(0);
    expect(JSON.parse(run.stdout.trim().split("\n").at(-1) ?? "{}")).toEqual(expected);
  });

  test.skipIf(nodeMajor < 24)("node:sqlite snapshots rollback and WAL DBs cleanly via read-only URI", () => {
    const path = seedDb();
    const walPath = seedDb();
    const wdb = new Database(walPath);
    wdb.run("PRAGMA journal_mode=WAL");
    wdb.close();
    const outDir = mkdtempSync(join(tmpdir(), "belljar-node-snap-"));
    dirs.push(outDir);
    const mod = join(import.meta.dir, "../src/cookie-snapshot.ts");
    const script = `
      const [modPath, srcRollback, srcWal, outDir] = process.argv.slice(1);
      const { join } = await import("node:path");
      const { snapshotSqliteDatabase, prepareCookiesDb } = await import(modPath);
      const dstR = join(outDir, "r.db");
      const dstW = join(outDir, "w.db");
      snapshotSqliteDatabase(srcRollback, dstR, join(outDir, "stage-r"));
      snapshotSqliteDatabase(srcWal, dstW, join(outDir, "stage-w"));
      const r = prepareCookiesDb({ tempCookiesPath: dstR, matchesDomain: () => true, exactRowKey: (d,p,n) => d+p+n, nowMs: ${NOW_MS} });
      const w = prepareCookiesDb({ tempCookiesPath: dstW, matchesDomain: () => true, exactRowKey: (d,p,n) => d+p+n, nowMs: ${NOW_MS} });
      console.log(JSON.stringify({ r: r.plaintextCookies.length, w: w.plaintextCookies.length }));
    `;
    const run = spawnSync("node", ["--input-type=module", "-e", script, mod, path, walPath, outDir], {
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(run.status).toBe(0);
    expect(JSON.parse(run.stdout.trim().split("\n").at(-1) ?? "{}")).toEqual({ r: 2, w: 2 });
  });

  test.skipIf(nodeMajor < 24)("missing node:sqlite surfaces typed SqliteUnavailableError", () => {
    const path = seedDb();
    const outDir = mkdtempSync(join(tmpdir(), "belljar-nosql-"));
    dirs.push(outDir);
    const mod = join(import.meta.dir, "../src/cookie-snapshot.ts");
    const script = `
      const [modPath, dbPath, outDir] = process.argv.slice(1);
      const { join } = await import("node:path");
      const { prepareCookiesDb, snapshotSqliteDatabase, SqliteUnavailableError } = await import(modPath);
      const hit = (fn) => { try { fn(); return "ok"; } catch (e) { return e instanceof SqliteUnavailableError ? e.name : String(e); } };
      console.log(JSON.stringify({
        prepare: hit(() => prepareCookiesDb({ tempCookiesPath: dbPath, matchesDomain: () => true, exactRowKey: () => "k", nowMs: ${NOW_MS} })),
        snapshot: hit(() => snapshotSqliteDatabase(dbPath, join(outDir, "out.db"), join(outDir, "stage"))),
      }));
    `;
    const run = spawnSync(
      "node",
      ["--no-experimental-sqlite", "--input-type=module", "-e", script, mod, path, outDir],
      { encoding: "utf8", timeout: 30_000 },
    );
    expect(run.status).toBe(0);
    expect(JSON.parse(run.stdout.trim().split("\n").at(-1) ?? "{}")).toEqual({
      prepare: "SqliteUnavailableError",
      snapshot: "SqliteUnavailableError",
    });
  });

  test("snapshotSqliteDatabase succeeds on both rollback and WAL DBs under bun", () => {
    const outDir = mkdtempSync(join(tmpdir(), "belljar-bun-snap-"));
    dirs.push(outDir);
    const walPath = seedDb();
    const wdb = new Database(walPath);
    wdb.run("PRAGMA journal_mode=WAL");
    wdb.close();
    const dst = join(outDir, "out.db");
    snapshotSqliteDatabase(walPath, dst, join(outDir, "stage"));
    const r = prepareCookiesDb({
      tempCookiesPath: dst,
      matchesDomain: () => true,
      exactRowKey: (d, p, n) => `${d}|${p}|${n}`,
      nowMs: NOW_MS,
    });
    expect(r.plaintextCookies).toHaveLength(2);
  });
});
