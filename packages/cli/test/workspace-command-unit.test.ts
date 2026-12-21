// SPDX-License-Identifier: Apache-2.0
// `belljar workspace ls|put|get|rm|delete` against a real daemon HTTP surface with an in-memory artifact store
// (a synthetic provider stands in for Chrome), and `browse open --workspace` on the create body.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryArtifactStore } from "@belljar/contracts";
import { startDaemon } from "@belljar/daemon";
import { parseBrowse } from "../src/browse-args.ts";
import { openSession } from "../src/browse-open.ts";
import { runCli } from "../src/cli.ts";

const API_KEY = "belljar_sk_workspace_cli_unit_0123456789";
const saved = { ...process.env };

const noBrowser = {
  capacity: () => ({
    nodeId: "node-ws-cli",
    bootId: "boot-ws-cli",
    sampledAtMs: Date.now(),
    state: "accepting",
    engineDigest: "fixture",
    isolation: "process_single_use",
    renderModes: ["headless-new"],
    warmSlots: 0,
    activeSlots: 0,
    maxActiveSlots: 1,
    freeMemoryMiB: 1024,
    freeCores: 1,
    coldCost: { memoryMiB: 1, cores: 0.01 },
    warmPromotionCost: { memoryMiB: 1, cores: 0.01 },
  }),
  status: () => undefined,
  stopRefill() {},
  async close() {},
  provider: {
    async acquire() {
      return { ok: false, outcome: "capacity_refused", requestId: randomUUID(), reason: "no_browser" };
    },
  },
};

async function cli(args: readonly string[]): Promise<{ code: number; out: string }> {
  const lines: string[] = [];
  const { log, error } = console;
  console.log = console.error = (...a: unknown[]) => lines.push(a.map(String).join(" "));
  try {
    return { code: await runCli(args), out: lines.join("\n") };
  } finally {
    Object.assign(console, { log, error });
  }
}

describe("belljar workspace (no Chrome)", () => {
  let daemon: ReturnType<typeof startDaemon>;
  let dir = "";
  let common: string[] = [];
  beforeAll(() => {
    daemon = startDaemon({
      hostname: "127.0.0.1",
      port: 0,
      customBackend: noBrowser as never,
      apiKeys: [{ keyId: "k", key: API_KEY, principalId: "tenant-cli" }],
      artifactStore: new MemoryArtifactStore(),
    });
    dir = mkdtempSync(join(tmpdir(), "belljar-ws-cli-"));
    writeFileSync(join(dir, "key"), `${API_KEY}\n`, { mode: 0o600 });
    common = ["--endpoint", daemon.origin, "--api-key-file", join(dir, "key")];
  });
  afterAll(async () => {
    await daemon?.close();
    rmSync(dir, { recursive: true, force: true });
  });
  afterEach(() => {
    for (const key of ["BELLJAR_RUNTIME_DIR", "BELLJAR_API_KEY", "BELLJAR_ENDPOINT"]) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  test("put, ls, get, rm and delete round-trip exact bytes", async () => {
    const local = join(dir, "resume.txt");
    const bytes = "Ada Lovelace\nengineer\n";
    writeFileSync(local, bytes);
    const sha = createHash("sha256").update(bytes).digest("hex");

    const put = await cli(["workspace", "put", "job-hunt", local, "--name", "cv.txt", ...common, "--json"]);
    expect(put.code).toBe(0);
    expect(JSON.parse(put.out)).toMatchObject({ ok: true, file: { filename: "cv.txt", sha256: sha } });

    const ls = await cli(["workspace", "ls", "job-hunt", ...common]);
    expect(ls.code).toBe(0);
    expect(ls.out).toContain(`cv.txt\t${bytes.length} B\tsha256=${sha}`);

    const out = join(dir, "fetched.txt");
    const got = await cli(["workspace", "get", "job-hunt", "cv.txt", "--out", out, ...common]);
    expect(got.code).toBe(0);
    expect(readFileSync(out, "utf8")).toBe(bytes);

    expect((await cli(["workspace", "rm", "job-hunt", "cv.txt", ...common])).code).toBe(0);
    const again = await cli(["workspace", "rm", "job-hunt", "cv.txt", ...common, "--json"]);
    expect(again.code).toBe(1);
    expect(JSON.parse(again.out)).toMatchObject({ ok: false, code: "not_found" });

    await cli(["workspace", "put", "job-hunt", local, ...common]);
    const deleted = await cli(["workspace", "delete", "job-hunt", ...common, "--json"]);
    expect(JSON.parse(deleted.out)).toMatchObject({ ok: true, deleted: true, deletedFiles: 1 });
  });

  test("bad usage, ids and keys fail with clear errors", async () => {
    expect((await cli(["workspace", "ls"])).code).toBe(1);
    expect((await cli(["workspace", "frobnicate", "x"])).code).toBe(1);
    const badId = await cli(["workspace", "ls", "Not Valid", ...common, "--json"]);
    expect(JSON.parse(badId.out)).toMatchObject({ ok: false, code: "invalid_workspace_id" });
    writeFileSync(join(dir, "wrong"), "belljar_sk_wrong_key\n");
    const wrong = ["--endpoint", daemon.origin, "--api-key-file", join(dir, "wrong")];
    expect((await cli(["workspace", "ls", "job-hunt", ...wrong])).code).toBe(3);
  });

  test("browse open --workspace sends workspaceId on create and validates it", async () => {
    const bodies: Record<string, unknown>[] = [];
    const fake = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        bodies.push((await req.json()) as Record<string, unknown>);
        return Response.json({ error: { code: "unauthorized" } }, { status: 403 });
      },
    });
    process.env.BELLJAR_RUNTIME_DIR = mkdtempSync(join(dir, "rt-"));
    process.env.BELLJAR_API_KEY = API_KEY;
    try {
      const open = (ws: string) =>
        parseBrowse([
          "open",
          "https://example.org/",
          "--endpoint",
          `http://127.0.0.1:${fake.port}`,
          "--workspace",
          ws,
          "--json",
        ]);
      const { log, error } = console;
      console.log = console.error = () => {};
      try {
        const request = open("job-hunt");
        if (typeof request === "number") throw new Error(`parse exit ${request}`);
        expect(await openSession(request)).not.toBe(0);
        const bad = open("Bad Id");
        if (typeof bad === "number") throw new Error(`parse exit ${bad}`);
        expect(await openSession(bad)).toBe(1);
      } finally {
        Object.assign(console, { log, error });
      }
      expect(bodies).toHaveLength(1);
      expect(bodies[0]?.workspaceId).toBe("job-hunt");
    } finally {
      await fake.stop(true);
    }
  });
});
