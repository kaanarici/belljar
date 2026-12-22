// SPDX-License-Identifier: Apache-2.0
// `belljar workspace`, `extension` and `audit` against a daemon, and the ids that `open` passes on.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { localArtifacts, zip } from "@belljar/contracts";
import { Daemon, KEY, OTHER_KEY, until } from "../../daemon/test/harness.ts";
import { parseBrowse } from "../src/browse-args.ts";
import { openSession } from "../src/browse-open.ts";
import { runCli } from "../src/cli.ts";
import { harness } from "./mcp-harness.ts";

const dir = mkdtempSync(join(tmpdir(), "belljar-server-cli-"));
const daemon = new Daemon({ artifacts: localArtifacts(join(dir, "artifacts")) });
const saved = { ...process.env };
let common: string[] = [];
beforeAll(async () => {
  await daemon.server.ready;
  process.env.BELLJAR_RUNTIME_DIR = join(dir, "runtime");
  common = ["--endpoint", daemon.server.origin, "--api-key-file", secret("key", KEY)];
});
afterAll(async () => {
  Object.assign(process.env, { BELLJAR_RUNTIME_DIR: saved.BELLJAR_RUNTIME_DIR ?? "" });
  if (saved.BELLJAR_RUNTIME_DIR === undefined) delete process.env.BELLJAR_RUNTIME_DIR;
  await daemon.server.close();
  rmSync(dir, { recursive: true, force: true });
});

function secret(name: string, value: string): string {
  writeFileSync(join(dir, name), `${value}\n`, { mode: 0o600 });
  return join(dir, name);
}
async function printed(work: () => Promise<number>): Promise<{ code: number; out: string }> {
  const lines: string[] = [];
  const { log, error } = console;
  console.log = console.error = (...args: unknown[]) => lines.push(args.map(String).join(" "));
  try {
    return { code: await work(), out: lines.join("\n") };
  } finally {
    Object.assign(console, { log, error });
  }
}
const cli = (...args: string[]) => printed(() => runCli(args));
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

describe("opening with a workspace and extensions", () => {
  test("the ids reach the server; wrong ones do not leave this machine", async () => {
    const asked: { workspaceId?: string; extensionIds?: string[] }[] = [];
    await using server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        asked.push((await req.json()) as object);
        return Response.json({ error: { code: "unauthorized" } }, { status: 403 });
      },
    });
    const at = ["--endpoint", `http://127.0.0.1:${server.port}`, "--api-key-file", join(dir, "key")];
    const open = async (...flags: string[]) => {
      const request = parseBrowse(["open", "https://a.test/", ...at, ...flags]);
      if (typeof request === "number") return request;
      return (await printed(() => openSession(request))).code;
    };
    const ids = (count: number) =>
      Array.from({ length: count }, (_, i) => ["--extension-id", `e${i}`]).flat();
    expect(await open("--workspace", "job-hunt", ...ids(2))).not.toBe(0);
    expect(asked).toMatchObject([{ workspaceId: "job-hunt", extensionIds: ["e0", "e1"] }]);
    for (const flags of [["--workspace", "Bad Id"], ["--extension-id", "../bad"], ids(9)])
      expect({ flags, code: await open(...flags) }).toEqual({ flags, code: 1 });
    expect(asked).toHaveLength(1);
  });

  test("over MCP too", async () => {
    const mcp = harness();
    const base = { url: "https://a.test/", allow: ["*"] };
    for (const extensionIds of [["../bad"], Array.from({ length: 9 }, (_, i) => `e${i}`), [7]])
      mcp.err(await mcp.call("browser_open", { ...base, extensionIds }));
    expect(mcp.log.opens).toHaveLength(0);
    mcp.meta(await mcp.call("browser_open", { ...base, extensionIds: ["ext-a", "ext-b"] }));
    expect(mcp.log.opens[0]?.extensionIds).toEqual(["ext-a", "ext-b"]);
    await mcp.handler.close();
  });
});
