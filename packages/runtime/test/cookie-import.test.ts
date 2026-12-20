// SPDX-License-Identifier: Apache-2.0
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import type net from "node:net";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import type { Readable, Writable } from "node:stream";
import type { SessionCookieState } from "@belljar/contracts";
import {
  createPipeTransport,
  inspectChromeBinary,
  isProcessGroupAlive,
  QuietCdpClient,
  signalProcessGroup,
} from "@belljar/engine";
import {
  CookieImportError,
  cookieMatchesDomains,
  EncryptedProfileStore,
  FileProfileStorage,
  generateProfileMasterKey,
  mergeImportedCookies,
  normalizeDomainFilters,
  readChromeCookies,
} from "../src/profiles.ts";

function hashDirectoryTree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir).sort()) {
      const full = join(dir, entry);
      const st = statSync(full);
      const rel = relative(root, full);
      if (st.isDirectory()) {
        out[`${rel}/`] = "dir";
        walk(full);
      } else if (st.isFile()) {
        out[rel] = createHash("sha256").update(readFileSync(full)).digest("hex");
      }
    }
  };
  walk(root);
  return out;
}

async function seedMockChromeProfile(
  chromePath: string,
  userDataDir: string,
  fakeHome: string,
  urls: readonly string[],
  hostRules: string,
): Promise<void> {
  // On Linux, Chrome persists session cookies (is_persistent=0) to Default/Cookies only when
  // restore_on_startup=1 ("Continue where you left off"); drive navigation via CDP + Browser.close
  // rather than --dump-dom, which hangs on Linux when session restore is enabled.
  const defDir = join(userDataDir, "Default");
  mkdirSync(defDir, { recursive: true });
  const prefsPath = join(defDir, "Preferences");
  if (!existsSync(prefsPath)) {
    writeFileSync(prefsPath, JSON.stringify({ session: { restore_on_startup: 1 } }));
  }
  const keychainFlags =
    process.platform === "darwin"
      ? ["--use-mock-keychain"]
      : process.platform === "linux"
        ? ["--password-store=basic"]
        : [];
  const child = spawn(
    chromePath,
    [
      "--headless=new",
      "--remote-debugging-pipe",
      ...keychainFlags,
      `--user-data-dir=${userDataDir}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-sync",
      "--disable-background-networking",
      `--host-resolver-rules=${hostRules}`,
      "about:blank",
    ],
    {
      env: { ...process.env, HOME: fakeHome },
      stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"],
      detached: true,
    },
  );
  const writePipe = child.stdio[3] as Writable | null;
  const readPipe = child.stdio[4] as Readable | null;
  const pid = child.pid;
  let stderrTail = "";
  child.stderr?.on("data", (d: Buffer | string) => {
    stderrTail = `${stderrTail}${typeof d === "string" ? d : d.toString("utf8")}`.slice(-2048);
  });
  child.stderr?.resume();
  const exited = once(child, "exit").then(
    ([code]) => (typeof code === "number" ? code : null),
    () => null,
  );
  if (!writePipe || !readPipe || pid === undefined) {
    if (pid !== undefined) signalProcessGroup(pid, "SIGKILL");
    throw new Error(`Chrome seed failed to open CDP pipes (stderr: ${stderrTail.trim()})`);
  }
  const cdp = new QuietCdpClient(createPipeTransport(writePipe, readPipe));
  try {
    const { targetId } = await cdp.send<{ targetId: string }>(
      "Target.createTarget",
      { url: "about:blank" },
      { timeoutMs: 15_000 },
    );
    const { sessionId } = await cdp.send<{ sessionId: string }>(
      "Target.attachToTarget",
      { targetId, flatten: true },
      { timeoutMs: 15_000 },
    );
    await cdp.send("Page.enable", {}, { sessionId, timeoutMs: 15_000 });
    for (const url of urls) {
      let loadTimer: ReturnType<typeof setTimeout> | undefined;
      let offLoad: (() => void) | undefined;
      const loaded = new Promise<void>((resolveLoad, rejectLoad) => {
        offLoad = cdp.on("Page.loadEventFired", (_params, sid) => {
          if (sid === sessionId) {
            offLoad?.();
            resolveLoad();
          }
        });
        loadTimer = setTimeout(() => {
          offLoad?.();
          rejectLoad(new Error(`Timed out waiting for loadEventFired on ${url}`));
        }, 15_000);
      });
      try {
        const nav = await cdp.send<{ errorText?: string }>(
          "Page.navigate",
          { url },
          { sessionId, timeoutMs: 15_000 },
        );
        if (nav.errorText) throw new Error(`Navigation error for ${url}: ${nav.errorText}`);
        await loaded;
      } finally {
        offLoad?.();
        if (loadTimer !== undefined) clearTimeout(loadTimer);
      }
    }
    await cdp.send("Browser.close", {}, { timeoutMs: 10_000 });
    let exitTimer: ReturnType<typeof setTimeout> | undefined;
    const code = await Promise.race([
      exited,
      new Promise<"timeout">((resolveExit) => {
        exitTimer = setTimeout(() => resolveExit("timeout"), 10_000);
      }),
    ]);
    if (exitTimer !== undefined) clearTimeout(exitTimer);
    if (code !== 0) {
      throw new Error(
        `Chrome seed exit failed (rc=${String(code)}, stderr=${stderrTail.trim().slice(-400)})`,
      );
    }
  } finally {
    cdp.close();
    writePipe.destroy();
    readPipe.destroy();
    child.stderr?.destroy();
    if (isProcessGroupAlive(pid)) {
      signalProcessGroup(pid, "SIGKILL");
      await exited;
    }
  }
}

describe("cookie-import domain filtering and conflict merge", () => {
  test("normalizes domain filters and rejects empty or invalid domains", () => {
    expect(normalizeDomainFilters(["Fixture.TEST", ".sub.fixture.test", "fixture.test"])).toEqual([
      "fixture.test",
      "sub.fixture.test",
    ]);
    expect(() => normalizeDomainFilters([])).toThrow(CookieImportError);
    for (const bad of ["", "  ", "*", "https://fixture.test", "a/b", "fixture..test", "fixture.test:80"]) {
      expect(() => normalizeDomainFilters([bad])).toThrow(CookieImportError);
    }
  });

  test("matches exact host and subdomains while rejecting suffix collisions and parent domains", () => {
    const filters = normalizeDomainFilters(["fixture.test"]);
    expect(cookieMatchesDomains("fixture.test", filters)).toBe(true);
    expect(cookieMatchesDomains(".fixture.test", filters)).toBe(true);
    expect(cookieMatchesDomains("app.fixture.test", filters)).toBe(true);
    expect(cookieMatchesDomains(".api.fixture.test", filters)).toBe(true);
    expect(cookieMatchesDomains("evilfixture.test", filters)).toBe(false);
    expect(cookieMatchesDomains("not-fixture.test", filters)).toBe(false);
    expect(cookieMatchesDomains("test", filters)).toBe(false);
    expect(cookieMatchesDomains("other.test", filters)).toBe(false);
  });

  test("filters outside domains, reports conflicting duplicates without overwriting, and preserves storage", () => {
    const store = new EncryptedProfileStore({ masterKey: generateProfileMasterKey() });
    store.save({
      principalId: "tenant-1",
      profileId: "acct",
      allowedOrigins: ["https://fixture.test"],
      data: {
        cookies: [
          { name: "sid", value: "existing-secret-1", domain: "fixture.test", path: "/", httpOnly: true },
        ],
        origins: [{ origin: "https://fixture.test", localStorage: { theme: "dark" } }],
        savedAtMs: 1_000,
      },
      nowMs: 1_000,
    });

    const incoming: SessionCookieState[] = [
      // Conflicting with existing profile cookie
      { name: "sid", value: "new-secret-2", domain: "fixture.test", path: "/", httpOnly: true },
      // Non-conflicting new cookie on subdomain
      { name: "prefs", value: "compact", domain: "app.fixture.test", path: "/" },
      // Source-batch conflict: host-only vs dot-domain with different values
      { name: "dup", value: "first-val", domain: "fixture.test", path: "/v1" },
      { name: "dup", value: "second-val", domain: ".fixture.test", path: "/v1" },
      // Outside domain filter: must never enter profile
      { name: "leak", value: "nope", domain: "evilfixture.test", path: "/" },
      { name: "other", value: "nope2", domain: "other.test", path: "/" },
    ];

    const res = store.importCookies({
      principalId: "tenant-1",
      profileId: "acct",
      cookies: incoming,
      domains: ["fixture.test"],
      nowMs: 2_000,
    });

    expect(res.importedCount).toBe(2); // prefs + first dup
    expect(res.filteredOutCount).toBe(2); // evilfixture.test + other.test
    expect(res.updated).toBe(true);
    expect(res.metadata.version).toBe(2);
    expect(res.conflicts).toEqual([
      {
        name: "dup",
        domain: ".fixture.test",
        path: "/v1",
        kind: "source_duplicate",
        reason: "value_mismatch",
      },
      {
        name: "sid",
        domain: "fixture.test",
        path: "/",
        kind: "existing_conflict",
        reason: "value_mismatch",
      },
    ]);
    // Conflict payloads never leak cookie values.
    expect(JSON.stringify(res.conflicts)).not.toContain("existing-secret-1");
    expect(JSON.stringify(res.conflicts)).not.toContain("new-secret-2");

    const loaded = store.load({ principalId: "tenant-1", profileId: "acct", nowMs: 2_000 });
    expect(loaded).not.toBeNull();
    const byName = new Map(loaded?.data.cookies.map((c) => [c.name, c]));
    expect(byName.get("sid")?.value).toBe("existing-secret-1"); // NOT overwritten
    expect(byName.get("dup")?.value).toBe("first-val"); // NOT overwritten
    expect(byName.get("prefs")?.value).toBe("compact");
    expect(byName.has("leak")).toBe(false);
    expect(byName.has("other")).toBe(false);
    expect(loaded?.data.origins).toEqual([
      { origin: "https://fixture.test", localStorage: { theme: "dark" } },
    ]);

    // Re-importing identical + conflicting batch does not bump version or overwrite.
    const rerun = store.importCookies({
      principalId: "tenant-1",
      profileId: "acct",
      cookies: incoming,
      domains: ["fixture.test"],
      nowMs: 3_000,
    });
    expect(rerun.importedCount).toBe(0);
    expect(rerun.updated).toBe(false);
    expect(rerun.metadata.version).toBe(2);
    expect(rerun.conflicts).toHaveLength(2);
  });

  test("handles plaintext synthetic Chrome SQLite DB, skips expired cookies, and fails closed on corrupt blobs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "belljar-sql-import-"));
    try {
      const defDir = join(dir, "Default");
      mkdirSync(defDir, { recursive: true });
      const dbPath = join(defDir, "Cookies");
      const db = new Database(dbPath);
      db.run(`
        CREATE TABLE cookies (
          host_key TEXT NOT NULL,
          name TEXT NOT NULL,
          value TEXT NOT NULL,
          path TEXT NOT NULL,
          expires_utc INTEGER NOT NULL,
          is_secure INTEGER NOT NULL,
          is_httponly INTEGER NOT NULL,
          samesite INTEGER NOT NULL,
          is_persistent INTEGER NOT NULL,
          encrypted_value BLOB
        )
      `);
      const nowMs = Date.now();
      const futureUs = Number(BigInt(nowMs + 3600_000) * 1000n + 11_644_473_600_000_000n);
      const pastUs = Number(BigInt(nowMs - 3600_000) * 1000n + 11_644_473_600_000_000n);
      const ins = db.prepare("INSERT INTO cookies VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
      ins.run("fixture.test", "live", "ok1", "/", futureUs, 0, 1, 1, 1, null);
      ins.run("fixture.test", "sess", "ok2", "/", 0, 0, 0, -1, 0, null);
      ins.run("fixture.test", "old", "expired", "/", pastUs, 0, 0, 1, 1, null);
      ins.run("other.test", "foreign", "no", "/", futureUs, 0, 0, 1, 1, null);
      db.close();

      const beforeHash = hashDirectoryTree(dir);
      const read = await readChromeCookies({ fromChromeDir: dir, domains: ["fixture.test"], nowMs });
      expect(read.filteredOutCount).toBe(1);
      expect(read.expiredCount).toBe(1);
      expect(read.cookies.map((c) => `${c.name}=${c.value}`)).toEqual(["live=ok1", "sess=ok2"]);
      expect(read.cookies.find((c) => c.name === "sess")?.expires).toBeUndefined();
      expect(hashDirectoryTree(dir)).toEqual(beforeHash);

      // Direct profile dir path (Default/) also works.
      const directRead = await readChromeCookies({ fromChromeDir: defDir, domains: ["fixture.test"], nowMs });
      expect(directRead.cookies).toHaveLength(2);
      expect(hashDirectoryTree(dir)).toEqual(beforeHash);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("mergeImportedCookies reports domain_scope_mismatch and attributes_mismatch", () => {
    const merged = mergeImportedCookies({
      existing: [
        { name: "a", value: "same", domain: "fixture.test", path: "/", httpOnly: true },
        { name: "b", value: "same", domain: "fixture.test", path: "/", httpOnly: true },
      ],
      incoming: [
        { name: "a", value: "same", domain: ".fixture.test", path: "/", httpOnly: true },
        { name: "b", value: "same", domain: "fixture.test", path: "/", httpOnly: false },
      ],
      domains: ["fixture.test"],
    });
    expect(merged.importedCount).toBe(0);
    expect(merged.conflicts.map((c) => `${c.name}:${c.reason}`).sort()).toEqual([
      "a:domain_scope_mismatch",
      "b:attributes_mismatch",
    ]);
  });

  test("fails closed with decryption_failed when encrypted_value cannot be decrypted by Chrome", async () => {
    const dir = mkdtempSync(join(tmpdir(), "belljar-bad-enc-"));
    try {
      const defDir = join(dir, "Default");
      mkdirSync(defDir, { recursive: true });
      const db = new Database(join(defDir, "Cookies"));
      db.run(`
        CREATE TABLE cookies (
          creation_utc INTEGER NOT NULL,
          host_key TEXT NOT NULL,
          top_frame_site_key TEXT NOT NULL DEFAULT '',
          name TEXT NOT NULL,
          value TEXT NOT NULL,
          encrypted_value BLOB NOT NULL,
          path TEXT NOT NULL,
          expires_utc INTEGER NOT NULL,
          is_secure INTEGER NOT NULL,
          is_httponly INTEGER NOT NULL,
          last_access_utc INTEGER NOT NULL,
          has_expires INTEGER NOT NULL,
          is_persistent INTEGER NOT NULL,
          priority INTEGER NOT NULL DEFAULT 1,
          samesite INTEGER NOT NULL DEFAULT -1,
          source_scheme INTEGER NOT NULL DEFAULT 0,
          source_port INTEGER NOT NULL DEFAULT -1,
          last_update_utc INTEGER NOT NULL DEFAULT 0,
          source_type INTEGER NOT NULL DEFAULT 0,
          has_cross_site_ancestor INTEGER NOT NULL DEFAULT 0
        )
      `);
      db.run("CREATE TABLE meta(key LONGVARCHAR NOT NULL UNIQUE PRIMARY KEY, value LONGVARCHAR)");
      db.run("INSERT INTO meta VALUES ('version', '24'), ('last_compatible_version', '24')");
      const nowMs = Date.now();
      const nowUs = Number(BigInt(nowMs) * 1000n + 11_644_473_600_000_000n);
      const futureUs = Number(BigInt(nowMs + 3600_000) * 1000n + 11_644_473_600_000_000n);
      const bogusCiphertext = Buffer.concat([Buffer.from("v11"), Buffer.alloc(48, 0xaa)]);
      db.prepare(
        "INSERT INTO cookies (creation_utc, host_key, name, value, encrypted_value, path, expires_utc, is_secure, is_httponly, last_access_utc, has_expires, is_persistent) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(nowUs, "fixture.test", "broken", "", bogusCiphertext, "/", futureUs, 0, 1, nowUs, 1, 1);
      db.close();

      await expect(
        readChromeCookies({ fromChromeDir: dir, domains: ["fixture.test"], nowMs }),
      ).rejects.toThrow(/could not decrypt/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("consistent SQLite snapshot survives concurrent WAL writes + wal_checkpoint(TRUNCATE) and preserves byte-identical quiescent sources", async () => {
    const dir = mkdtempSync(join(tmpdir(), "belljar-wal-snapshot-"));
    try {
      const defDir = join(dir, "Default");
      mkdirSync(defDir, { recursive: true });
      const dbPath = join(defDir, "Cookies");
      const nowMs = Date.now();
      const futureUs = Number(BigInt(nowMs + 3600_000) * 1000n + 11_644_473_600_000_000n);
      const rowCount = 250;

      const initDb = new Database(dbPath);
      initDb.run("PRAGMA journal_mode=WAL");
      initDb.run(`
        CREATE TABLE cookies (
          host_key TEXT NOT NULL,
          name TEXT NOT NULL,
          value TEXT NOT NULL,
          path TEXT NOT NULL,
          expires_utc INTEGER NOT NULL,
          is_secure INTEGER NOT NULL,
          is_httponly INTEGER NOT NULL,
          samesite INTEGER NOT NULL,
          is_persistent INTEGER NOT NULL,
          encrypted_value BLOB
        )
      `);
      initDb.run("BEGIN");
      const ins = initDb.prepare("INSERT INTO cookies VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
      for (let i = 0; i < rowCount; i++) {
        ins.run("fixture.test", `c_${i}`, `b0_${"x".repeat(512)}`, "/", futureUs, 0, 1, 1, 1, null);
      }
      initDb.run("COMMIT");
      initDb.close();

      // Part 1: Concurrent writer committing atomic multi-row updates + PRAGMA wal_checkpoint(TRUNCATE).
      const writerCode = `
        import { Database } from "bun:sqlite";
        const db = new Database(${JSON.stringify(dbPath)});
        db.run("PRAGMA busy_timeout = 5000");
        db.run("PRAGMA synchronous = OFF");
        const upd = db.prepare("UPDATE cookies SET value = ? || substr(value, instr(value, '_'))");
        let b = 1;
        const stopAt = Date.now() + 15000;
        while (Date.now() < stopAt) {
          try {
            db.run("BEGIN IMMEDIATE");
            upd.run("b" + b);
            db.run("COMMIT");
            if (b % 2 === 0) db.run("PRAGMA wal_checkpoint(TRUNCATE)");
            b++;
          } catch {
            // Transient contention while reader checkpoints is expected.
          }
        }
        db.close();
      `;
      const writer = Bun.spawn(["bun", "-e", writerCode], { stdout: "ignore", stderr: "ignore" });
      try {
        await new Promise((r) => setTimeout(r, 80));
        const seenBatches = new Set<string>();
        for (let i = 0; i < 60; i++) {
          const read = await readChromeCookies({ fromChromeDir: dir, domains: ["fixture.test"], nowMs });
          expect(read.cookies).toHaveLength(rowCount);
          const batches = new Set(read.cookies.map((c) => c.value.split("_")[0]));
          expect(batches.size).toBe(1);
          seenBatches.add([...batches][0] as string);
        }
        expect(seenBatches.size).toBeGreaterThan(1);
      } finally {
        writer.kill();
        await writer.exited;
      }

      // Part 2: Quiescent WAL directory (with -wal and -shm present) stays 100% byte-identical.
      const beforeQuiescent = hashDirectoryTree(dir);
      const quietRead = await readChromeCookies({ fromChromeDir: dir, domains: ["fixture.test"], nowMs });
      expect(quietRead.cookies).toHaveLength(rowCount);
      expect(hashDirectoryTree(dir)).toEqual(beforeQuiescent);

      // Part 3: Read-only WAL directory without -shm also succeeds and stays 100% byte-identical.
      rmSync(`${dbPath}-shm`, { force: true });
      const beforeReadOnly = hashDirectoryTree(dir);
      chmodSync(defDir, 0o555);
      try {
        const roRead = await readChromeCookies({ fromChromeDir: dir, domains: ["fixture.test"], nowMs });
        expect(roRead.cookies).toHaveLength(rowCount);
      } finally {
        chmodSync(defDir, 0o755);
      }
      expect(hashDirectoryTree(dir)).toEqual(beforeReadOnly);

      // Part 4: Plain filesystem path with URI-special characters (? and #) succeeds without SQLITE_OPEN_URI.
      const specialDir = join(dir, "prof?q=1#frag");
      const specialDef = join(specialDir, "Default");
      mkdirSync(specialDef, { recursive: true });
      const specialDb = new Database(join(specialDef, "Cookies"));
      specialDb.run(
        "CREATE TABLE cookies (host_key TEXT, name TEXT, value TEXT, path TEXT, expires_utc INTEGER, is_secure INTEGER, is_httponly INTEGER, samesite INTEGER, is_persistent INTEGER, encrypted_value BLOB)",
      );
      specialDb
        .prepare("INSERT INTO cookies VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run("fixture.test", "special_path", "ok_uri_free", "/", futureUs, 0, 1, 1, 1, null);
      specialDb.close();
      const specialRead = await readChromeCookies({
        fromChromeDir: specialDir,
        domains: ["fixture.test"],
        nowMs,
      });
      expect(specialRead.cookies.map((c) => `${c.name}=${c.value}`)).toEqual(["special_path=ok_uri_free"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 45_000);
});

describe("real temp-HOME Chrome profile import (mock keychain)", () => {
  let server: http.Server;
  let port: number;
  let chromePath: string;

  beforeAll(async () => {
    chromePath = inspectChromeBinary().executablePath;
    server = http.createServer((req, res) => {
      res.setHeader("connection", "close");
      if (req.url === "/fixture-login") {
        res.writeHead(200, {
          "content-type": "text/html",
          "set-cookie": [
            "auth_tok=tok_fixture_42; Path=/; HttpOnly; Max-Age=3600; SameSite=Lax",
            "sess_tok=ephemeral_77; Path=/; HttpOnly",
          ],
        });
        res.end("<html><body>fixture logged in</body></html>");
        return;
      }
      if (req.url === "/other-login") {
        res.writeHead(200, {
          "content-type": "text/html",
          "set-cookie": ["other_secret=do_not_import; Path=/; HttpOnly; Max-Age=3600"],
        });
        res.end("<html><body>other logged in</body></html>");
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    port = (server.address() as net.AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
  });

  test("reads encrypted mock-keychain cookies into EncryptedProfileStore, filters outside domains, and leaves source byte-identical", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "belljar-n6-unit-"));
    try {
      const fakeHome = join(scratch, "home");
      const chromeDir = join(scratch, "chrome-src");
      const storeDir = join(scratch, "profiles");
      mkdirSync(fakeHome, { recursive: true });
      mkdirSync(chromeDir, { recursive: true });

      await seedMockChromeProfile(
        chromePath,
        chromeDir,
        fakeHome,
        [`http://other.test:${port}/other-login`, `http://fixture.test:${port}/fixture-login`],
        "MAP fixture.test 127.0.0.1, MAP other.test 127.0.0.1",
      );

      const beforeSnapshot = hashDirectoryTree(chromeDir);
      const store = new EncryptedProfileStore({
        masterKey: generateProfileMasterKey(),
        storage: new FileProfileStorage(storeDir),
      });

      const res = await store.importFromChrome({
        principalId: "local-user",
        profileId: "chrome-login",
        fromChromeDir: chromeDir,
        domains: ["fixture.test"],
        chromePath,
      });

      expect(res.importedCount).toBe(2);
      expect(res.filteredOutCount).toBe(1);
      expect(res.conflicts).toEqual([]);
      expect(res.metadata.allowedOrigins).toEqual(["https://fixture.test"]);

      const loaded = store.load({ principalId: "local-user", profileId: "chrome-login" });
      expect(loaded).not.toBeNull();
      const map = new Map(loaded?.data.cookies.map((c) => [c.name, c]));
      expect(map.get("auth_tok")).toMatchObject({
        value: "tok_fixture_42",
        domain: "fixture.test",
        path: "/",
        httpOnly: true,
        sameSite: "Lax",
      });
      expect(map.get("sess_tok")).toMatchObject({
        value: "ephemeral_77",
        domain: "fixture.test",
        path: "/",
        httpOnly: true,
      });
      expect(map.get("sess_tok")?.expires).toBeUndefined();
      expect(map.has("other_secret")).toBe(false);

      // Source Chrome profile must remain 100% byte-identical.
      expect(hashDirectoryTree(chromeDir)).toEqual(beforeSnapshot);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 45_000);
});
