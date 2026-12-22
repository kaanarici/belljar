// SPDX-License-Identifier: Apache-2.0
// A saved login is never lost or replaced because its key, its file or its lock is not as it should be.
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
import { HOST_ID } from "@belljar/engine";
import { generateProfileMasterKey } from "@belljar/runtime";
import { LoginFolder, type ProfileDir } from "../src/profile-dir.ts";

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

let root = "";
let profiles: ProfileDir;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "belljar-profile-dir-"));
  profiles = {
    dir: join(root, "logins"),
    keyFile: join(root, "key-disk/master.key"),
    chosen: { dir: false, keyFile: false },
  };
});
afterEach(() => {
  noLinks = false;
  onWritten = undefined;
  rmSync(root, { recursive: true, force: true });
});

const ORIGINS = ["https://a.test"];
/** Each call is a server that has just started, so nothing is remembered from the last one. */
const save = (profileId: string, value: string, extra: { ttlMs?: number } = {}) =>
  new LoginFolder(profiles).serverStore().saveAsync({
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
  (await new LoginFolder(profiles).serverStore().loadAsync({ principalId: "me", profileId }))?.data.cookies[0]
    ?.value ?? null;
const reasonOf = (work: Promise<unknown>) =>
  work.then(
    (value) => `worked: ${JSON.stringify(value)}`,
    (error) => error.reason as string,
  );
const loginFiles = () => readdirSync(profiles.dir).filter((name) => name.endsWith(".json"));
const contents = () =>
  Object.fromEntries(loginFiles().map((n) => [n, readFileSync(join(profiles.dir, n), "utf8")]));
const newKey = () => `${Buffer.from(generateProfileMasterKey()).toString("hex")}\n`;

describe("the key", () => {
  test("missing while logins are there: nothing is created or replaced, and the login is back with its key", async () => {
    await save("acct", "ada");
    const [key, before] = [readFileSync(profiles.keyFile), contents()];
    rmSync(join(root, "key-disk"), { recursive: true });
    expect(await reasonOf(load("acct"))).toBe("key_missing");
    expect(await reasonOf(save("acct", "eve"))).toBe("key_missing");
    expect(await reasonOf(save("other", "eve"))).toBe("key_missing");
    expect(existsSync(profiles.keyFile)).toBe(false);
    expect(contents()).toEqual(before);
    fs.mkdirSync(join(root, "key-disk"));
    writeFileSync(profiles.keyFile, key);
    expect(await load("acct")).toBe("ada");
  });

  test("valid but not the one these logins were saved with: refused for every login, also a new one", async () => {
    await save("acct", "ada");
    const before = contents();
    writeFileSync(profiles.keyFile, newKey());
    for (const work of [() => load("acct"), () => save("acct", "eve"), () => save("other", "eve")])
      expect(await reasonOf(work())).toBe("key_wrong");
    expect(contents()).toEqual(before);
  });

  test.each(["", "not a key\n", "ab".repeat(31)])(
    "damaged (%p): reported, and left as it is",
    async (text) => {
      await save("acct", "ada");
      const before = contents();
      writeFileSync(profiles.keyFile, text);
      expect(await reasonOf(load("acct"))).toBe("key_damaged");
      expect(await reasonOf(save("acct", "eve"))).toBe("key_damaged");
      expect(readFileSync(profiles.keyFile, "utf8")).toBe(text);
      expect(contents()).toEqual(before);
    },
  );

  test("servers that save their first logins at the same moment all use one key, and none is refused", async () => {
    const script = `import { LoginFolder } from ${JSON.stringify(join(import.meta.dir, "../src/profile-dir.ts"))};
      await new LoginFolder(${JSON.stringify(profiles)}).serverStore().saveAsync({
        principalId: "me", profileId: "from-" + process.pid, allowedOrigins: [],
        data: { cookies: [{ name: "login", value: "x", domain: "example.com", path: "/" }], origins: [], savedAtMs: 1 },
      });`;
    for (let round = 0; round < 3; round++) {
      rmSync(profiles.dir, { recursive: true, force: true });
      rmSync(join(root, "key-disk"), { recursive: true, force: true });
      const servers = Array.from({ length: 6 }, () =>
        Bun.spawn([process.execPath, "-e", script], { stderr: "pipe" }),
      );
      const failures = await Promise.all(servers.map((server) => new Response(server.stderr).text()));
      expect(failures.join("")).toBe("");
      expect(loginFiles()).toHaveLength(6);
      for (const { pid } of servers) {
        const login = await new LoginFolder(profiles).serverStore().loadAsync({
          principalId: "me",
          profileId: `from-${pid}`,
        });
        expect(login?.metadata.version).toBe(1);
      }
      expect(readdirSync(join(root, "key-disk"))).toEqual(["master.key"]);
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
    expect(linksRefused).toBe(1);
    expect(statSync(profiles.keyFile).mode & 0o777).toBe(0o600);
    expect(readdirSync(join(root, "key-disk"))).toEqual(["master.key"]);
    expect(await load("acct")).toBe("ada");
    const key = readFileSync(profiles.keyFile, "utf8");
    await save("other", "bob");
    expect(readFileSync(profiles.keyFile, "utf8")).toBe(key);
  });

  test("a folder that cannot be written says so and names it", async () => {
    fs.mkdirSync(join(root, "key-disk"));
    chmodSync(join(root, "key-disk"), 0o500);
    await expect(save("acct", "ada")).rejects.toMatchObject({
      reason: "storage_failed",
      message: expect.stringContaining(profiles.keyFile),
    });
    chmodSync(join(root, "key-disk"), 0o700);
  });
});

test("a session follows its login folder to a new path, and refuses once its server uses another", async () => {
  await save("acct", "ada");
  const folder = new LoginFolder(profiles);
  const store = folder.serverStore();
  const here = { dir: profiles.dir, keyFile: profiles.keyFile, principalId: "me" };
  const again = async () => {
    const login = await store.loadAsync({ principalId: "me", profileId: "acct" });
    if (login) await store.saveAsync({ ...login.metadata, data: login.data });
    return login?.data.cookies[0]?.value;
  };
  symlinkSync(profiles.dir, join(root, "same"));
  folder.serverIs(here, { ...here, dir: join(root, "same") });
  expect(await reasonOf(again())).toBe('worked: "ada"');
  const before = contents();
  for (const change of [
    { dir: join(root, "other") },
    { keyFile: join(root, "other.key") },
    { principalId: "them" },
  ]) {
    folder.serverIs(here, { ...here, ...change });
    expect(await reasonOf(again())).toBe("other_server");
    expect(await reasonOf(store.loadAsync({ principalId: "me", profileId: "never-saved" }))).toBe(
      "other_server",
    );
  }
  expect(contents()).toEqual(before);
});

describe("while a server runs", () => {
  /** One server, which has saved a login already. */
  const running = async () => {
    const store = new LoginFolder(profiles).serverStore();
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
    const key = readFileSync(profiles.keyFile);
    const before = contents();
    for (const [change, reason] of [
      [() => rmSync(profiles.keyFile), "key_missing"],
      [() => writeFileSync(profiles.keyFile, newKey()), "key_wrong"],
      [() => writeFileSync(profiles.keyFile, "broken"), "key_damaged"],
    ] as const) {
      change();
      for (const id of ["first", "second"]) expect([reason, await server.keep(id)]).toEqual([reason, reason]);
      expect(await server.open("first")).toBe(reason);
      expect(contents()).toEqual(before);
    }
    writeFileSync(profiles.keyFile, key);
    expect(await server.keep("second")).toBe('worked: "saved"');
    expect(await server.open("first")).toStartWith("worked");
  });

  test("a chosen folder that goes missing is not made again, and its logins are not called unknown", async () => {
    fs.mkdirSync(profiles.dir);
    profiles = { ...profiles, chosen: { dir: true, keyFile: false } };
    const server = await running();
    rmSync(profiles.dir, { recursive: true });
    expect(await server.keep("second")).toBe("folder_missing");
    expect(await server.open("first")).toBe("folder_missing");
    expect(existsSync(profiles.dir)).toBe(false);
  });

  test("a login is checked as it lies on the disk before it replaces an earlier one", async () => {
    const server = await running();
    const before = contents();
    let swapped = false;
    // The key changes in the moment between encrypting the login and putting it in place.
    onWritten = (path) => {
      if (swapped || !path.includes(".tmp-")) return;
      swapped = true;
      writeFileSync(profiles.keyFile, newKey());
    };
    expect(await server.keep("first")).toBe("key_wrong");
    expect(swapped).toBe(true);
    expect(contents()).toEqual(before);
    expect(readdirSync(profiles.dir).filter((name) => name.startsWith(".tmp-"))).toEqual([]);
  });
});

describe("a key someone chose", () => {
  test("is never made for them: a missing one is probably on a disk that is not there", async () => {
    profiles = { ...profiles, chosen: { dir: false, keyFile: true } };
    await expect(save("acct", "ada")).rejects.toMatchObject({
      reason: "key_missing",
      message: expect.stringContaining("openssl rand -hex 32"),
    });
    expect(existsSync(profiles.keyFile)).toBe(false);
    fs.mkdirSync(join(root, "key-disk"));
    writeFileSync(profiles.keyFile, newKey());
    await save("acct", "ada");
    expect(await load("acct")).toBe("ada");
  });

  test("that is a link to nothing is called missing", async () => {
    fs.mkdirSync(join(root, "key-disk"));
    fs.symlinkSync(join(root, "gone"), profiles.keyFile);
    expect(await reasonOf(save("acct", "ada"))).toBe("key_missing");
    expect(existsSync(join(root, "gone"))).toBe(false);
  });

  test("and is still being written is waited for", async () => {
    fs.mkdirSync(join(root, "key-disk"));
    const script = `const fs = require("node:fs"); const [file, key] = process.argv.slice(1);
      const fd = fs.openSync(file, "wx", 0o600); console.log("begun"); setTimeout(() => fs.writeSync(fd, key), 200);`;
    const writer = Bun.spawn([process.execPath, "-e", script, profiles.keyFile, newKey()], {
      stdout: "pipe",
    });
    await writer.stdout.getReader().read();
    expect(readFileSync(profiles.keyFile, "utf8")).toBe("");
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
      const file = join(profiles.dir, loginFiles()[0] as string);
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
    const file = join(profiles.dir, loginFiles()[0] as string);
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
    const file = join(profiles.dir, loginFiles()[0] as string);
    await save("other", "bob");
    const elsewhere = { principalId: "me", profileId: "acct", allowedOrigins: ["https://b.test"] };
    expect(await reasonOf(new LoginFolder(profiles).serverStore().loadAsync(elsewhere))).toBe(
      "aad_or_tag_mismatch",
    );
    const record = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify({ ...record, authTag: Buffer.alloc(16).toString("base64") }));
    await expect(load("acct")).rejects.toMatchObject({
      reason: "login_damaged",
      message: expect.stringContaining(file),
    });
  });

  test("that is the only one and damaged leaves no way to tell a wrong key, so nothing is saved", async () => {
    await save("acct", "ada");
    writeFileSync(join(profiles.dir, loginFiles()[0] as string), "{");
    writeFileSync(profiles.keyFile, newKey());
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

describe("a lock left on a login", () => {
  const lock = (holder: { pid: number; host?: string; createdAtMs: number }) => {
    const path = join(profiles.dir, `${loginFiles()[0]}.lock`);
    writeFileSync(path, JSON.stringify({ token: "left", host: HOST_ID, ...holder }));
    return path;
  };
  /** A process that is alive for the length of a test. */
  const bystander = () => Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 30_000)"]);

  test("by an earlier process with this server's number, or one reused since, does not delay a save", async () => {
    await save("acct", "ada");
    const reused = bystander();
    try {
      for (const pid of [process.pid, reused.pid]) {
        const path = lock({ pid, createdAtMs: Date.now() - 3_600_000 });
        const began = performance.now();
        await save("acct", `by ${pid}`);
        expect(performance.now() - began).toBeLessThan(1_000);
        expect(existsSync(path)).toBe(false);
        expect(await load("acct")).toBe(`by ${pid}`);
      }
    } finally {
      reused.kill();
    }
  });

  test("by a process still at work is waited for without holding up the server, and never taken", async () => {
    await save("acct", "ada");
    const holder = bystander();
    await Bun.sleep(50);
    const path = lock({ pid: holder.pid, createdAtMs: Date.now() });
    let longestPause = 0;
    let last = performance.now();
    const pulse = setInterval(() => {
      longestPause = Math.max(longestPause, performance.now() - last);
      last = performance.now();
    }, 5);
    try {
      expect(await reasonOf(save("acct", "eve"))).toBe("busy");
      expect(longestPause).toBeLessThan(1_000);
      expect(readFileSync(path, "utf8")).toContain(`"pid":${holder.pid}`);
    } finally {
      clearInterval(pulse);
      holder.kill();
      await holder.exited;
    }
    await save("acct", "ada again");
    expect(await load("acct")).toBe("ada again");
  }, 15_000);

  test("by another host is taken once it is old, whatever process has that number here", async () => {
    await save("acct", "ada");
    const path = lock({ pid: process.pid, host: "elsewhere", createdAtMs: Date.now() });
    fs.utimesSync(path, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
    await save("acct", "ada again");
    expect(await load("acct")).toBe("ada again");
  });
});
