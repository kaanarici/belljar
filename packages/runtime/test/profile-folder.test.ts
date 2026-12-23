// SPDX-License-Identifier: Apache-2.0
// Saved logins of this user: a key that nobody has to make, and that is never made twice or in place of a lost one.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openProfileFolder } from "../src/profile-folder.ts";
import { ProfileAuthError, ProfileError } from "../src/profiles.ts";

const NAMES = ["BELLJAR_HOME", "BELLJAR_PROFILE_DIR", "BELLJAR_PROFILE_KEY", "BELLJAR_PROFILE_KEY_FILE"];
const before = NAMES.map((name) => [name, process.env[name]] as const);
let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "belljar-home-"));
  for (const name of NAMES) delete process.env[name];
  process.env.BELLJAR_HOME = home;
});
afterEach(() => {
  for (const [name, value] of before)
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  rmSync(home, { recursive: true, force: true });
});

const who = { principalId: "local-user", profileId: "acct" };
const login = {
  ...who,
  allowedOrigins: ["https://app.example.net"],
  data: {
    cookies: [{ name: "sid", value: "s3cret", domain: "app.example.net", path: "/" }],
    origins: [],
    savedAtMs: 1,
  },
};
const keyFile = () => join(home, "profiles", "master.key");
const mode = (path: string) => (statSync(path).mode & 0o777).toString(8);

test("opening writes nothing; the first save makes a key and files only this user can read", () => {
  expect(openProfileFolder().load(who)).toBeNull();
  expect(readdirSync(home)).toEqual([]);
  expect(openProfileFolder().save(login).version).toBe(1);
  expect([mode(join(home, "profiles")), mode(keyFile())]).toEqual(["700", "600"]);
  const key = readFileSync(keyFile(), "utf8");
  expect(key).toMatch(/^[0-9a-f]{64}\n$/);
  expect(openProfileFolder().load(who)?.data).toEqual(login.data);
  openProfileFolder().save({ ...login, profileId: "other" });
  expect(readFileSync(keyFile(), "utf8")).toBe(key);
  const files = readdirSync(join(home, "profiles"), { recursive: true, encoding: "utf8" });
  const saved = files.filter((name) => name.endsWith(".json")).map((name) => join(home, "profiles", name));
  expect(saved).toHaveLength(2);
  for (const path of saved) {
    expect(mode(path)).toBe("600");
    expect(readFileSync(path, "utf8")).not.toContain("s3cret");
  }
});

test("a lost key is not replaced, and a wrong one opens nothing", () => {
  openProfileFolder().save(login);
  const key = readFileSync(keyFile(), "utf8");
  rmSync(keyFile());
  for (const use of [() => openProfileFolder().load(who), () => openProfileFolder().save(login)])
    expect(use).toThrow("their key is gone");
  expect(existsSync(keyFile())).toBe(false);
  writeFileSync(keyFile(), "not a key");
  expect(() => openProfileFolder().load(who)).toThrow(ProfileError);
  process.env.BELLJAR_PROFILE_KEY = "00".repeat(32);
  expect(() => openProfileFolder().load(who)).toThrow(ProfileAuthError);
  process.env.BELLJAR_PROFILE_KEY = key;
  expect(openProfileFolder().load(who)?.metadata.version).toBe(1);
});

test("with a key of one's own no key is written beside the logins, and a chosen file is never made", () => {
  process.env.BELLJAR_PROFILE_KEY = Buffer.alloc(32, 5).toString("base64");
  openProfileFolder().save(login);
  expect(existsSync(keyFile())).toBe(false);
  delete process.env.BELLJAR_PROFILE_KEY;
  process.env.BELLJAR_PROFILE_KEY_FILE = join(home, "mounted.key");
  expect(() => openProfileFolder().save({ ...login, profileId: "b" })).toThrow("There is no key file");
  writeFileSync(join(home, "mounted.key"), Buffer.alloc(32, 5));
  expect(openProfileFolder().load(who)?.data).toEqual(login.data);
});
