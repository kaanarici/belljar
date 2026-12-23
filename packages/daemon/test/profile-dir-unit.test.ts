// SPDX-License-Identifier: Apache-2.0
// A saved login is never lost or replaced because its key or its file is not as it should be.
import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import fs, {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateProfileMasterKey, isSamePlace, LoginFolder } from "@belljar/runtime";

// exFAT and some network folders refuse links.
let noLinks = false;
let linksRefused = 0;
/** Called after each file is written through. */
let onWritten: ((path: string) => void) | undefined;
const opened = new Map<number, string>();
const { closeSync, linkSync, openSync } = fs;
mock.module("node:fs", () => ({
  ...fs,
  default: fs,
  openSync: (path: string, ...rest: [fs.OpenMode, fs.Mode?]) => {
    const fd = openSync(path, ...rest);
    opened.set(fd, String(path));
    return fd;
  },
  closeSync: (fd: number) => {
    closeSync(fd);
    onWritten?.(opened.get(fd) ?? "");
  },
  linkSync: (from: string, to: string) => {
    if (!noLinks) return linkSync(from, to);
    linksRefused++;
    throw Object.assign(new Error("ENOTSUP: operation not supported on socket, link"), { code: "ENOTSUP" });
  },
}));
afterAll(() => {
  mock.module("node:fs", () => ({ ...fs, default: fs }));
});

const home = process.env.BELLJAR_HOME;
let root = "";
let dir = "";
let keyFile = "";
/** What somebody named. The rest is where Belljar keeps it by itself. */
let chosen: { dir?: string; keyFile?: string };
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "belljar-profile-dir-"));
  process.env.BELLJAR_HOME = root;
  dir = join(root, "profiles");
  keyFile = join(dir, "master.key");
  chosen = {};
});
afterEach(() => {
  noLinks = false;
  onWritten = undefined;
  if (home === undefined) delete process.env.BELLJAR_HOME;
  else process.env.BELLJAR_HOME = home;
  rmSync(root, { recursive: true, force: true });
});

const ORIGINS = ["https://a.test"];
/** Each call is a server that has just started, so nothing is remembered from the last one. */
const save = (profileId: string, value: string, extra: { ttlMs?: number } = {}) =>
  new LoginFolder(chosen).store.saveAsync({
    principalId: "me",
    profileId,
    allowedOrigins: ORIGINS,
    data: {
      cookies: [{ name: "login", value, domain: "a.test", path: "/", secure: true, httpOnly: true }],
      origins: [],
      savedAtMs: 1,
    },
    ...extra,
  });
const load = async (profileId: string) =>
  (await new LoginFolder(chosen).store.loadAsync({ principalId: "me", profileId }))?.data.cookies[0]?.value ??
  null;
const reasonOf = (work: Promise<unknown>) =>
  work.then(
    (value) => `worked: ${JSON.stringify(value)}`,
    (error) => error.reason as string,
  );
const loginFiles = () => readdirSync(dir).filter((name) => name.endsWith(".json"));
const contents = () => Object.fromEntries(loginFiles().map((n) => [n, readFileSync(join(dir, n), "utf8")]));
const newKey = () => `${Buffer.from(generateProfileMasterKey()).toString("hex")}\n`;

describe("the key", () => {
  test("missing while logins are there: nothing is created or replaced, and the login is back with its key", async () => {
    await save("acct", "ada");
    const [key, before] = [readFileSync(keyFile), contents()];
    rmSync(keyFile);
    expect(await reasonOf(load("acct"))).toBe("key_missing");
    expect(await reasonOf(save("acct", "eve"))).toBe("key_missing");
    expect(await reasonOf(save("other", "eve"))).toBe("key_missing");
    expect(existsSync(keyFile)).toBe(false);
    expect(contents()).toEqual(before);
    writeFileSync(keyFile, key);
    expect(await load("acct")).toBe("ada");
  });

  test("in the environment: no file is made of it, and another one opens and replaces nothing", async () => {
    const own = newKey().trim();
    process.env.BELLJAR_PROFILE_KEY = own;
    try {
      await save("acct", "ada");
      expect(existsSync(keyFile)).toBe(false);
      expect(await load("acct")).toBe("ada");
      const before = contents();
      process.env.BELLJAR_PROFILE_KEY = Buffer.alloc(32, 5).toString("base64");
      expect(await reasonOf(load("acct"))).toBe("key_wrong");
      expect(await reasonOf(save("acct", "eve"))).toBe("key_wrong");
      delete process.env.BELLJAR_PROFILE_KEY;
      expect(await reasonOf(save("other", "eve"))).toBe("key_missing");
      expect(contents()).toEqual(before);
      process.env.BELLJAR_PROFILE_KEY = "too short";
      expect(() => new LoginFolder()).toThrow("BELLJAR_PROFILE_KEY is not 32 bytes");
      // Owners of sessions compare these. It must tell keys apart, and show none.
      process.env.BELLJAR_PROFILE_KEY = own;
      expect(new LoginFolder().keyFile).not.toContain(own);
    } finally {
      delete process.env.BELLJAR_PROFILE_KEY;
    }
  });

  test("valid but not the one these logins were saved with: refused for every login, also a new one", async () => {
    await save("acct", "ada");
    const before = contents();
    writeFileSync(keyFile, newKey());
    for (const work of [() => load("acct"), () => save("acct", "eve"), () => save("other", "eve")])
      expect(await reasonOf(work())).toBe("key_wrong");
    expect(contents()).toEqual(before);
  });

  test.each(["", "not a key\n", "ab".repeat(31)])(
    "damaged (%p): reported, and left as it is",
    async (text) => {
      await save("acct", "ada");
      const before = contents();
      writeFileSync(keyFile, text);
      expect(await reasonOf(load("acct"))).toBe("key_damaged");
      expect(await reasonOf(save("acct", "eve"))).toBe("key_damaged");
      expect(readFileSync(keyFile, "utf8")).toBe(text);
      expect(contents()).toEqual(before);
    },
  );

  test("servers that save their first logins at the same moment all use one key, and none is refused", async () => {
    const script = `import { LoginFolder } from ${JSON.stringify(join(import.meta.dir, "../../runtime/src/login-folder.ts"))};
      await new LoginFolder().store.saveAsync({
        principalId: "me", profileId: "from-" + process.pid, allowedOrigins: [],
        data: { cookies: [{ name: "login", value: "x", domain: "example.com", path: "/" }], origins: [], savedAtMs: 1 },
      });`;
    for (let round = 0; round < 3; round++) {
      rmSync(dir, { recursive: true, force: true });
      const servers = Array.from({ length: 6 }, () =>
        Bun.spawn([process.execPath, "-e", script], { env: { ...process.env }, stderr: "pipe" }),
      );
      const failures = await Promise.all(servers.map((server) => new Response(server.stderr).text()));
      expect(failures.join("")).toBe("");
      expect(loginFiles()).toHaveLength(6);
      for (const { pid } of servers) {
        const login = await new LoginFolder(chosen).store.loadAsync({
          principalId: "me",
          profileId: `from-${pid}`,
        });
        expect(login?.metadata.version).toBe(1);
      }
      expect(readdirSync(dir).filter((name) => !name.endsWith(".json"))).toEqual(["master.key"]);
    }
  }, 30_000);

  test("opening a login that was never saved writes nothing", async () => {
    expect(await load("acct")).toBeNull();
    expect(readdirSync(root)).toEqual([]);
  });

  test("is created on a disk without links, readable only by its owner, and never over another", async () => {
    noLinks = true;
    await save("acct", "ada");
    noLinks = false;
    expect(linksRefused).toBeGreaterThan(0);
    expect(statSync(keyFile).mode & 0o777).toBe(0o600);
    expect(readdirSync(dir).filter((name) => !name.endsWith(".json"))).toEqual(["master.key"]);
    expect(await load("acct")).toBe("ada");
    const key = readFileSync(keyFile, "utf8");
    await save("other", "bob");
    expect(readFileSync(keyFile, "utf8")).toBe(key);
  });

  test("a folder that cannot be written says so and names it", async () => {
    fs.mkdirSync(dir);
    chmodSync(dir, 0o500);
    await expect(save("acct", "ada")).rejects.toMatchObject({
      reason: "storage_failed",
      message: expect.stringContaining(keyFile),
    });
    chmodSync(dir, 0o700);
  });
});

test("a folder is the same by whatever path, but not with another key or for another principal", async () => {
  await save("acct", "ada");
  const here = { dir, keyFile, principalId: "me" };
  const same = join(root, "same");
  symlinkSync(dir, same);
  expect(isSamePlace(here, { ...here, dir: same, keyFile: join(same, "master.key") })).toBe(true);
  for (const change of [
    { dir: join(root, "other") },
    { keyFile: join(root, "other.key") },
    { principalId: "them" },
  ])
    expect(isSamePlace(here, { ...here, ...change })).toBe(false);
});

describe("while a server runs", () => {
  /** One server, which has saved a login already. */
  const running = async () => {
    const store = new LoginFolder(chosen).store;
    const data = {
      cookies: [{ name: "login", value: "x", domain: "example.com", path: "/" }],
      origins: [],
      savedAtMs: 1,
    };
    const keep = (profileId: string) =>
      reasonOf(
        store.saveAsync({ principalId: "me", profileId, allowedOrigins: ORIGINS, data }).then(() => "saved"),
      );
    expect(await keep("first")).toBe('worked: "saved"');
    return { keep, open: (profileId: string) => reasonOf(store.loadAsync({ principalId: "me", profileId })) };
  };

  test("a key that goes missing, breaks or changes stops every save and every open from then on", async () => {
    const server = await running();
    const key = readFileSync(keyFile);
    const before = contents();
    for (const [change, reason] of [
      [() => rmSync(keyFile), "key_missing"],
      [() => writeFileSync(keyFile, newKey()), "key_wrong"],
      [() => writeFileSync(keyFile, "broken"), "key_damaged"],
    ] as const) {
      change();
      for (const id of ["first", "second"]) expect([reason, await server.keep(id)]).toEqual([reason, reason]);
      expect(await server.open("first")).toBe(reason);
      expect(contents()).toEqual(before);
    }
    writeFileSync(keyFile, key);
    expect(await server.keep("second")).toBe('worked: "saved"');
    expect(await server.open("first")).toStartWith("worked");
  });

  test("a chosen folder that goes missing is not made again, and its logins are not called unknown", async () => {
    fs.mkdirSync(dir);
    chosen = { dir };
    const server = await running();
    rmSync(dir, { recursive: true });
    expect(await server.keep("second")).toBe("folder_missing");
    expect(await server.open("first")).toBe("folder_missing");
    expect(existsSync(dir)).toBe(false);
  });

  test("a login is checked as it lies on the disk before it replaces an earlier one", async () => {
    const server = await running();
    const before = contents();
    let swapped = false;
    // The key changes in the moment between encrypting the login and putting it in place.
    onWritten = (path) => {
      if (swapped || !path.includes(".tmp-")) return;
      swapped = true;
      writeFileSync(keyFile, newKey());
    };
    expect(await server.keep("first")).toBe("key_wrong");
    expect(swapped).toBe(true);
    expect(contents()).toEqual(before);
    expect(readdirSync(dir).filter((name) => name.startsWith(".tmp-"))).toEqual([]);
  });
});

describe("a key someone chose", () => {
  beforeEach(() => {
    keyFile = join(root, "key-disk/master.key");
    chosen = { keyFile };
  });
  test("is never made for them: a missing one is probably on a disk that is not there", async () => {
    await expect(save("acct", "ada")).rejects.toMatchObject({
      reason: "key_missing",
      message: expect.stringContaining("openssl rand -hex 32"),
    });
    expect(existsSync(keyFile)).toBe(false);
    fs.mkdirSync(join(root, "key-disk"));
    writeFileSync(keyFile, newKey());
    await save("acct", "ada");
    expect(await load("acct")).toBe("ada");
  });

  test("that is a link to nothing is called missing", async () => {
    fs.mkdirSync(join(root, "key-disk"));
    fs.symlinkSync(join(root, "gone"), keyFile);
    expect(await reasonOf(save("acct", "ada"))).toBe("key_missing");
    expect(existsSync(join(root, "gone"))).toBe(false);
  });

  test("and is still being written is waited for", async () => {
    fs.mkdirSync(join(root, "key-disk"));
    const script = `const fs = require("node:fs"); const [file, key] = process.argv.slice(1);
      const fd = fs.openSync(file, "wx", 0o600); console.log("begun"); setTimeout(() => fs.writeSync(fd, key), 200);`;
    const writer = Bun.spawn([process.execPath, "-e", script, keyFile, newKey()], {
      stdout: "pipe",
    });
    await writer.stdout.getReader().read();
    expect(readFileSync(keyFile, "utf8")).toBe("");
    await save("acct", "ada");
    await writer.exited;
    expect(await load("acct")).toBe("ada");
  });
});

describe("a login's file", () => {
  test.each(["", "{", '{"profileId":"acct"}'])(
    "damaged (%p): not mistaken for missing, not replaced",
    async (text) => {
      await save("acct", "ada");
      const file = join(dir, loginFiles()[0] as string);
      await save("other", "bob");
      writeFileSync(file, text);
      expect(await reasonOf(load("acct"))).toBe("login_damaged");
      expect(await reasonOf(save("acct", "eve"))).toBe("login_damaged");
      expect(readFileSync(file, "utf8")).toBe(text);
      expect(await load("other")).toBe("bob");
    },
  );

  test("that no longer opens is not replaced, while others still work", async () => {
    await save("acct", "ada");
    const file = join(dir, loginFiles()[0] as string);
    await save("other", "bob");
    const record = JSON.parse(readFileSync(file, "utf8"));
    const changed = JSON.stringify({
      ...record,
      ciphertext: Buffer.from("something else").toString("base64"),
    });
    writeFileSync(file, changed);
    expect(await reasonOf(save("acct", "eve"))).toBe("login_damaged");
    expect(readFileSync(file, "utf8")).toBe(changed);
    await save("other", "bea");
    expect(await load("other")).toBe("bea");
  });

  test("that no longer opens is reported when it is opened too, unless only the caller's origins are wrong", async () => {
    await save("acct", "ada");
    const file = join(dir, loginFiles()[0] as string);
    await save("other", "bob");
    const elsewhere = { principalId: "me", profileId: "acct", allowedOrigins: ["https://b.test"] };
    expect(await reasonOf(new LoginFolder(chosen).store.loadAsync(elsewhere))).toBe("aad_or_tag_mismatch");
    const record = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify({ ...record, authTag: Buffer.alloc(16).toString("base64") }));
    await expect(load("acct")).rejects.toMatchObject({
      reason: "login_damaged",
      message: expect.stringContaining(file),
    });
  });

  test("that is the only one and damaged leaves no way to tell a wrong key, so nothing is saved", async () => {
    await save("acct", "ada");
    writeFileSync(join(dir, loginFiles()[0] as string), "{");
    writeFileSync(keyFile, newKey());
    expect(await reasonOf(save("other", "bob"))).toBe("key_wrong");
    expect(loginFiles()).toHaveLength(1);
  });

  test("that has expired can be saved again", async () => {
    await save("acct", "ada", { ttlMs: -1 });
    expect(await reasonOf(load("acct"))).toBe("profile_expired");
    await save("acct", "ada again");
    expect(await load("acct")).toBe("ada again");
  });
});
