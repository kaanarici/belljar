// SPDX-License-Identifier: Apache-2.0
// Saved logins, wherever they are kept: in memory or in a folder.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProfileBundleData } from "@belljar/contracts";
import {
  EncryptedProfileStore,
  FileProfileStorage,
  generateProfileMasterKey,
  MemoryProfileStorage,
  ProfileRefusedError,
  type ProfileStorage,
  ProfileStoreError,
} from "@belljar/runtime";
import { profileRefusal } from "../src/profiles.ts";

const root = mkdtempSync(join(tmpdir(), "belljar-profiles-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const login = (value: string): ProfileBundleData => ({
  cookies: [{ name: "sid", value, domain: "app.example.net", path: "/", httpOnly: true }],
  origins: [],
  savedAtMs: 1,
});
const alice = { principalId: "alice", profileId: "work" };
const allowedOrigins = ["https://app.example.net"];

/** Where a tenant's "work" login is kept. */
async function keyOf(principalId: string): Promise<string> {
  let asked = "";
  const storage = new MemoryProfileStorage();
  storage.get = (key) => {
    asked = key;
    return null;
  };
  await new EncryptedProfileStore({ masterKey: generateProfileMasterKey(), storage }).loadAsync({
    ...alice,
    principalId,
  });
  return asked;
}

let runs = 0;
const places: [string, () => () => ProfileStorage][] = [
  [
    "memory",
    () => {
      const storage = new MemoryProfileStorage();
      return () => storage;
    },
  ],
  [
    "folder",
    () => {
      const folder = join(root, `${++runs}`);
      return () => new FileProfileStorage(folder);
    },
  ],
];

describe.each(places)("profiles in %s", (_name, place) => {
  /** Every call is another process with the same key and the same place. */
  const setup = () => {
    const masterKey = generateProfileMasterKey();
    const open = place();
    return {
      masterKey,
      storage: open(),
      start: () => new EncryptedProfileStore({ masterKey, storage: open() }),
    };
  };

  test("opens in another process, for the same tenant and origins only", async () => {
    const { start } = setup();
    const saved = await start().saveAsync({ ...alice, allowedOrigins, data: login("alice-secret") });
    expect(saved).toMatchObject({ ...alice, version: 1, allowedOrigins });
    expect(saved).not.toHaveProperty("ciphertext");
    const loaded = await start().loadAsync({ ...alice, allowedOrigins: ["https://app.example.net/path"] });
    expect(loaded?.data).toEqual(login("alice-secret"));
    expect(await start().loadAsync({ ...alice, principalId: "bob" })).toBeNull();
    expect(await start().loadAsync({ ...alice, profileId: "home" })).toBeNull();
    await expect(
      start().loadAsync({ ...alice, allowedOrigins: ["https://evil.example"] }),
    ).rejects.toMatchObject({ code: "PROFILE_AUTH_FAILED", reason: "aad_or_tag_mismatch" });
  });

  test("a sealed login that was moved, edited or opened with another key stays shut", async () => {
    const { start, storage } = setup();
    await start().saveAsync({ ...alice, allowedOrigins, data: login("alice-secret") });
    const [mine, theirs] = [await keyOf("alice"), await keyOf("bob")];
    const record = await storage.get(mine);
    if (!record) throw new Error("nothing was saved");
    expect(JSON.stringify(record)).not.toContain("alice-secret");
    const shut = { reason: "aad_or_tag_mismatch" };
    await storage.put(theirs, record, 0);
    await expect(start().loadAsync({ ...alice, principalId: "bob" })).rejects.toMatchObject(shut);
    const evil = ["https://evil.example"];
    await storage.put(mine, { ...record, version: 2, allowedOrigins: evil }, 1);
    await expect(start().loadAsync({ ...alice, allowedOrigins: evil })).rejects.toMatchObject(shut);
    await expect(start().loadAsync(alice)).rejects.toMatchObject(shut);
    const stranger = new EncryptedProfileStore({ masterKey: generateProfileMasterKey(), storage });
    await expect(stranger.loadAsync(alice)).rejects.toMatchObject(shut);
  });

  test("of writers who saw the same version, exactly one wins", async () => {
    const { start } = setup();
    for (const expectedVersion of [0, 1]) {
      const values = ["one", "two", "three", "four"];
      const race = await Promise.allSettled(
        values.map((value) =>
          start().saveAsync({ ...alice, allowedOrigins, expectedVersion, data: login(value) }),
        ),
      );
      const winners = race.flatMap((result, index) => (result.status === "fulfilled" ? [values[index]] : []));
      expect(winners).toHaveLength(1);
      const reasons = race.flatMap((result) => (result.status === "rejected" ? [result.reason.reason] : []));
      expect(reasons).toEqual(Array(3).fill("version_conflict"));
      const loaded = await start().loadAsync(alice);
      expect(loaded?.metadata.version).toBe(expectedVersion + 1);
      expect(loaded?.data).toEqual(login(winners[0] ?? ""));
    }
    await expect(
      start().saveAsync({ ...alice, allowedOrigins, expectedVersion: 7, data: login("x") }),
    ).rejects.toMatchObject({ expectedVersion: 7, actualVersion: 2 });
  });

  test("one that signs nobody in is refused, and does not take the place of one that does", async () => {
    const { start } = setup();
    await start().saveAsync({ ...alice, allowedOrigins, data: login("alice-secret") });
    const [app = ""] = allowedOrigins;
    const attempts: [string, Record<string, string>, string, string][] = [
      ["work", { a: "1" }, app, "empty"],
      ["nothing", {}, app, "empty"],
      ["partial", { a: "1" }, "app.example.net:443", "invalid_origin"],
    ];
    for (const [profileId, localStorage, allowed, reason] of attempts) {
      const data = { cookies: [], origins: [{ origin: app, localStorage }], savedAtMs: 1 };
      await expect(
        start().saveAsync({ ...alice, profileId, allowedOrigins: [allowed], data }),
      ).rejects.toMatchObject({ code: "PROFILE_REFUSED", reason });
    }
    expect(await start().loadAsync({ ...alice, profileId: "nothing" })).toBeNull();
    expect((await start().loadAsync(alice))?.data).toEqual(login("alice-secret"));
    // Storage alone is enough where there was nothing.
    const data = { cookies: [], origins: [{ origin: app, localStorage: { a: "1" } }], savedAtMs: 1 };
    expect((await start().saveAsync({ ...alice, profileId: "stored", allowedOrigins, data })).version).toBe(
      1,
    );
  });

  test("a login ends at its time, and a new key still opens old ones", async () => {
    const { start, masterKey, storage } = setup();
    await start().saveAsync({ ...alice, allowedOrigins, data: login("old"), nowMs: 1_000, ttlMs: 500 });
    expect((await start().loadAsync({ ...alice, nowMs: 1_500 }))?.data).toEqual(login("old"));
    await expect(start().loadAsync({ ...alice, nowMs: 1_501 })).rejects.toMatchObject({
      reason: "profile_expired",
    });
    const next = generateProfileMasterKey();
    const rotated = new EncryptedProfileStore({
      keys: { default: masterKey, next },
      activeKeyId: "next",
      storage,
    });
    expect((await rotated.loadAsync({ ...alice, nowMs: 1_100 }))?.data).toEqual(login("old"));
    const saved = await rotated.saveAsync({ ...alice, allowedOrigins, data: login("new") });
    expect(saved).toMatchObject({ keyId: "next", version: 2 });
    await expect(start().loadAsync(alice)).rejects.toMatchObject({ reason: "unknown_key_id" });
  });
});

test("a folder keeps private files that name neither the tenant nor the login", () => {
  const folder = join(root, "private");
  const store = new EncryptedProfileStore({
    masterKey: generateProfileMasterKey(),
    storage: new FileProfileStorage(folder),
  });
  for (const value of ["first", "second"])
    store.save({ principalId: "alice@example.net", profileId: "work", allowedOrigins, data: login(value) });
  expect(statSync(folder).mode & 0o777).toBe(0o700);
  const names = readdirSync(folder, { recursive: true }).map(String);
  expect(names.join()).not.toContain("alice");
  const files = names.map((name) => join(folder, name)).filter((path) => statSync(path).isFile());
  expect(files).toHaveLength(1);
  expect(statSync(files[0] ?? "").mode & 0o777).toBe(0o600);
  expect(readFileSync(files[0] ?? "", "utf8")).not.toContain("second");
});

test("a revoked login is wiped, and its name stays taken", () => {
  const storage = new FileProfileStorage(join(root, "revoked"));
  const store = new EncryptedProfileStore({ masterKey: generateProfileMasterKey(), storage });
  store.save({ ...alice, allowedOrigins, data: login("secret") });
  expect(store.revoke("bob", "work")).toBe(false);
  expect(store.revoke("alice", "work")).toBe(true);
  expect(store.getEncryptedRecord("alice", "work")).toMatchObject({ ciphertext: "", iv: "", authTag: "" });
  const revoked = { reason: "profile_revoked" };
  expect(() => store.load(alice)).toThrow(expect.objectContaining(revoked));
  expect(() => store.save({ ...alice, allowedOrigins, data: login("again") })).toThrow(
    expect.objectContaining(revoked),
  );
  expect(store.delete("alice", "work")).toBe(true);
  expect(store.load(alice)).toBeNull();
});

test("keys are 32 bytes", () => {
  for (const options of [{}, { masterKey: new Uint8Array(16) }, { keys: { a: new Uint8Array(31) } }])
    expect(() => new EncryptedProfileStore(options)).toThrow(
      expect.objectContaining({ reason: "invalid_key" }),
    );
});

test("a caller hears what to do about a login, and never where the server keeps its key", () => {
  const blank = profileRefusal(new ProfileRefusedError("no_page", "Open the site first"));
  expect(blank).toMatchObject({ status: 409, reason: "profile_no_page", message: "Open the site first" });
  const missing = new ProfileStoreError("key_missing", "There is no key file /srv/keys/master.key");
  const lost = profileRefusal(missing);
  expect(lost).toMatchObject({ status: 500, reason: "profile_key_missing" });
  expect((lost as Error).message).not.toContain("/srv");
  // It names the line that does say it, for whoever runs the server.
  expect((lost as Error).message).toContain("(key_missing)");
  expect((lost as Error).message).toContain('begins with "belljar-daemon: Saved logins"');
  const store = new EncryptedProfileStore({ masterKey: new Uint8Array(32), isCallers: true });
  expect((profileRefusal(missing, store) as Error).message).toBe(missing.message);
});
