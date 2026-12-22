// SPDX-License-Identifier: Apache-2.0
// `belljar workspace`, `extension` and `audit` against a daemon.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { localArtifacts, zip } from "@belljar/contracts";
import { Daemon, KEY, OTHER_KEY, until } from "../../daemon/test/harness.ts";
import { run, scratch } from "./cli-harness.ts";

const dir = scratch();
const daemon = new Daemon({ artifacts: localArtifacts(join(dir, "artifacts")) });
let common: string[] = [];
beforeAll(async () => {
  await daemon.server.ready;
  common = ["--endpoint", daemon.server.origin, "--api-key-file", secret("key", KEY)];
});
afterAll(() => daemon.server.close());

function secret(name: string, value: string): string {
  writeFileSync(join(dir, name), `${value}\n`, { mode: 0o600 });
  return join(dir, name);
}
const cli = (...args: string[]) => run(args, { BELLJAR_RUNTIME_DIR: join(dir, "runtime") });
async function json(...args: string[]) {
  const { code, out } = await cli(...args, ...common, "--json");
  return { exit: code, ...JSON.parse(out) };
}

describe("belljar workspace", () => {
  test("keeps a file, gives it back, and says when there is none", async () => {
    const local = join(dir, "resume.txt");
    writeFileSync(local, "Ada Lovelace\n");
    expect(await json("workspace", "put", "job-hunt", local, "--name", "cv.txt")).toMatchObject({
      exit: 0,
      file: { filename: "cv.txt", bytes: 13 },
    });
    expect((await cli("workspace", "ls", "job-hunt", ...common)).out).toContain("cv.txt\t13 B\tsha256=");
    const out = join(dir, "fetched.txt");
    expect((await cli("workspace", "get", "job-hunt", "cv.txt", "--out", out, ...common)).code).toBe(0);
    expect(readFileSync(out, "utf8")).toBe("Ada Lovelace\n");
    expect(await json("workspace", "rm", "job-hunt", "cv.txt")).toMatchObject({ exit: 0, ok: true });
    expect(await json("workspace", "rm", "job-hunt", "cv.txt")).toMatchObject({
      exit: 1,
      code: "not_found",
    });
    await json("workspace", "put", "job-hunt", local);
    expect(await json("workspace", "delete", "job-hunt")).toMatchObject({ deletedFiles: 1 });
  });
});

describe("belljar extension", () => {
  const manifest = (more = {}) =>
    JSON.stringify({ manifest_version: 3, name: "Cli Ext", version: "0.4.0", ...more });

  test("uploads a ZIP and a folder, lists, shows and removes them", async () => {
    const [file, folder] = [join(dir, "ext.zip"), join(dir, "unpacked")];
    writeFileSync(file, zip([{ path: "manifest.json", data: Buffer.from(manifest()) }]));
    mkdirSync(folder);
    writeFileSync(join(folder, "manifest.json"), manifest({ host_permissions: ["https://a.test/*"] }));
    expect(await json("extension", "upload", "from-zip", file)).toMatchObject({
      exit: 0,
      extension: { extensionId: "from-zip" },
    });
    expect((await cli("extension", "upload", "from-dir", folder, ...common)).out).toContain(
      "Cli Ext\tv0.4.0",
    );
    const { extensions } = await json("extension", "ls");
    expect(extensions.map((one: { extensionId: string }) => one.extensionId)).toEqual([
      "from-dir",
      "from-zip",
    ]);
    expect((await cli("extension", "inspect", "from-dir", ...common)).out).toContain("https://a.test/*");
    expect((await json("extension", "inspect", "nope")).exit).toBe(1);
    expect((await json("extension", "rm", "from-zip")).exit).toBe(0);
    expect((await json("extension", "rm", "from-zip")).exit).toBe(1);
  });

  test("a dangerous one is refused as a policy matter", async () => {
    const folder = join(dir, "proxy-ext");
    mkdirSync(folder);
    writeFileSync(join(folder, "manifest.json"), manifest({ permissions: ["proxy"] }));
    expect(await json("extension", "upload", "proxy-ext", folder)).toMatchObject({
      exit: 3,
      ok: false,
      code: "blocked_permission:proxy",
    });
  });
});

test("belljar audit ls shows a tenant its own events and an admin everyone's", async () => {
  await daemon.create("audit-a");
  await daemon.create("audit-b", {}, { token: OTHER_KEY });
  const list = async (...more: string[]) => {
    const { events } = await json("audit", "ls", "--event", "lease.created", ...more);
    return new Set(events.map(({ principalId }: { principalId: string }) => principalId));
  };
  await until(async () => (await list()).size === 1);
  expect(await list()).toEqual(new Set(["tenant-a"]));
  const admin = secret("admin", "admin-token");
  expect(await list("--admin-token-file", admin)).toEqual(new Set(["tenant-a", "tenant-b"]));
  expect((await cli("audit", "ls", ...common)).out).toContain("lease.created");
  const first = await json("audit", "ls", "--limit", "1");
  const next = await json("audit", "ls", "--limit", "1", "--cursor", String(first.nextCursor));
  expect(next.events[0].id).not.toBe(first.events[0].id);
  expect((await json("audit", "ls", "--limit", "none")).exit).toBe(1);
});

test("a wrong key, a wrong id and wrong words say so", async () => {
  const wrong = ["--endpoint", daemon.server.origin, "--api-key-file", secret("wrong", "belljar_sk_wrong")];
  for (const command of [
    ["workspace", "ls", "job-hunt"],
    ["extension", "ls"],
    ["audit", "ls"],
  ])
    expect({ command, code: (await cli(...command, ...wrong)).code }).toEqual({ command, code: 3 });
  expect(await json("workspace", "ls", "Not Valid")).toMatchObject({
    exit: 1,
    code: "invalid_workspace_id",
  });
  for (const command of [
    ["workspace", "ls"],
    ["workspace", "frobnicate", "x"],
    ["extension", "upload", "only-id"],
    ["audit", "export"],
  ])
    expect({ command, code: (await cli(...command)).code }).toEqual({ command, code: 1 });
  expect((await cli("--help")).out).toContain("workspace");
  expect(await cli("extension", "--help")).toMatchObject({ code: 0 });
});
