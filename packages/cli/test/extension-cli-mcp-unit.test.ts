// SPDX-License-Identifier: Apache-2.0
// `belljar extension` against a mock `/v1/extensions*` server, `browse open --extension-id` parsing, and MCP
// `browser_open` extensionIds validation and forwarding. No Chrome.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryArtifactStore } from "@belljar/contracts";
import { packZipEntries, serveExtensionRoute } from "@belljar/contracts/extensions";
import { parseBrowse } from "../src/browse-args.ts";
import { openSession } from "../src/browse-open.ts";
import { runCli } from "../src/cli.ts";
import { harness } from "./mcp-harness.ts";

const API_KEY = "belljar_sk_extension_cli_unit_0123456789";
const enc = (s: string) => new TextEncoder().encode(s);
const manifest = (extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    manifest_version: 3,
    name: "Cli Ext",
    version: "0.4.0",
    permissions: ["storage"],
    ...extra,
  });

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

describe("belljar extension (mock server, no Chrome)", () => {
  let server: ReturnType<typeof Bun.serve>;
  let dir = "";
  let common: string[] = [];
  const requests: string[] = [];
  beforeAll(() => {
    const store = new MemoryArtifactStore();
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname;
        requests.push(`${req.method} ${path}`);
        const principal = req.headers.get("authorization") === `Bearer ${API_KEY}` ? "p1" : undefined;
        return serveExtensionRoute(req, path, store, principal, "req");
      },
    });
    dir = mkdtempSync(join(tmpdir(), "belljar-ext-cli-"));
    writeFileSync(join(dir, "key"), `${API_KEY}\n`, { mode: 0o600 });
    common = ["--endpoint", `http://127.0.0.1:${server.port}`, "--api-key-file", join(dir, "key")];
  });
  afterAll(async () => {
    await server?.stop(true);
    rmSync(dir, { recursive: true, force: true });
  });

  test("help lists the command and its usage", async () => {
    expect((await cli(["--help"])).out).toContain("extension <sub>");
    const help = await cli(["extension", "--help"]);
    expect(help.code).toBe(0);
    expect(help.out).toContain("upload <id> <dirOrZip>");
  });

  test("upload (zip and dir), ls, inspect and rm round-trip", async () => {
    const zip = join(dir, "ext.zip");
    writeFileSync(zip, packZipEntries([{ path: "manifest.json", data: enc(manifest()) }]));
    const unpacked = join(dir, "unpacked");
    mkdirSync(unpacked);
    writeFileSync(join(unpacked, "manifest.json"), manifest({ host_permissions: ["https://a.test/*"] }));
    writeFileSync(join(unpacked, "bg.js"), "1;");

    const fromZip = await cli(["extension", "upload", "zip-ext", zip, ...common, "--json"]);
    expect(fromZip.code).toBe(0);
    expect(JSON.parse(fromZip.out)).toMatchObject({ ok: true, extension: { extensionId: "zip-ext" } });
    const fromDir = await cli(["extension", "upload", "dir-ext", unpacked, ...common]);
    expect(fromDir.code).toBe(0);
    expect(fromDir.out).toContain("Uploaded dir-ext\tCli Ext\tv0.4.0");

    const ls = await cli(["extension", "ls", ...common, "--json"]);
    const ids = (JSON.parse(ls.out) as { extensions: { extensionId: string }[] }).extensions.map(
      (e) => e.extensionId,
    );
    expect(ids).toEqual(["dir-ext", "zip-ext"]);

    const inspect = await cli(["extension", "inspect", "dir-ext", ...common]);
    expect(inspect.out).toContain("host permissions:     https://a.test/*");
    expect(inspect.out).toContain("files: 2");
    const missing = await cli(["extension", "inspect", "nope", ...common, "--json"]);
    expect(missing.code).toBe(1);
    expect(JSON.parse(missing.out)).toMatchObject({ ok: false, code: "not_found" });

    expect((await cli(["extension", "rm", "zip-ext", ...common])).code).toBe(0);
    expect((await cli(["extension", "rm", "zip-ext", ...common])).code).toBe(1);
  });

  test("a blocked proxy permission fails closed before upload; bad usage and keys fail", async () => {
    const bad = join(dir, "proxy-ext");
    mkdirSync(bad);
    writeFileSync(join(bad, "manifest.json"), manifest({ permissions: ["proxy"] }));
    const before = requests.length;
    const refused = await cli(["extension", "upload", "proxy-ext", bad, ...common, "--json"]);
    expect(refused.code).toBe(3);
    expect(JSON.parse(refused.out)).toMatchObject({ ok: false, code: "blocked_permission:proxy" });
    expect(requests.length).toBe(before);

    expect((await cli(["extension", "upload", "only-id"])).code).toBe(1);
    expect((await cli(["extension", "frob"])).code).toBe(1);
    writeFileSync(join(dir, "wrong"), "belljar_sk_wrong\n");
    const wrong = ["--endpoint", `http://127.0.0.1:${server.port}`, "--api-key-file", join(dir, "wrong")];
    expect((await cli(["extension", "ls", ...wrong])).code).toBe(3);
  });
});

describe("browse open --extension-id", () => {
  test("repeatable ids reach the create body; invalid ids are refused locally", async () => {
    const bodies: Record<string, unknown>[] = [];
    const fake = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        bodies.push((await req.json()) as Record<string, unknown>);
        return Response.json({ error: { code: "unauthorized" } }, { status: 403 });
      },
    });
    const saved = { rt: process.env.BELLJAR_RUNTIME_DIR, key: process.env.BELLJAR_API_KEY };
    const rt = mkdtempSync(join(tmpdir(), "belljar-ext-rt-"));
    process.env.BELLJAR_RUNTIME_DIR = rt;
    process.env.BELLJAR_API_KEY = API_KEY;
    const { log, error } = console;
    console.log = console.error = () => {};
    try {
      const open = (...ids: string[]) => {
        const flags = ids.flatMap((id) => ["--extension-id", id]);
        const req = parseBrowse([
          "open",
          "https://a.test/",
          "--endpoint",
          `http://127.0.0.1:${fake.port}`,
          ...flags,
        ]);
        if (typeof req === "number") throw new Error(`parse exit ${req}`);
        return req;
      };
      const parsed = open("ext-a", "ext-b");
      expect(parsed.values["extension-id"]).toEqual(["ext-a", "ext-b"]);
      expect(await openSession(parsed)).not.toBe(0);
      expect(await openSession(open("../bad"))).toBe(1);
      expect(await openSession(open(...Array.from({ length: 9 }, (_, i) => `e${i}`)))).toBe(1);
    } finally {
      Object.assign(console, { log, error });
      for (const [k, v] of [
        ["BELLJAR_RUNTIME_DIR", saved.rt],
        ["BELLJAR_API_KEY", saved.key],
      ] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      await fake.stop(true);
      rmSync(rt, { recursive: true, force: true });
    }
    expect(bodies).toHaveLength(1);
    expect(bodies[0]?.extensionIds).toEqual(["ext-a", "ext-b"]);
  });
});

describe("MCP browser_open extensionIds", () => {
  test("schema advertises extensionIds", async () => {
    const tool = (await harness().tools()).find((t) => t.name === "browser_open");
    const props = (tool?.inputSchema.properties ?? {}) as Record<string, unknown>;
    expect(props.extensionIds).toMatchObject({ type: "array" });
  });

  test("invalid or too many ids fail closed before any browser opens", async () => {
    const h = harness();
    const base = { url: "https://a.test/", allow: ["*"] };
    expect(h.err(await h.call("browser_open", { ...base, extensionIds: ["../bad"] })).message).toContain(
      "../bad",
    );
    const nine = Array.from({ length: 9 }, (_, i) => `e${i}`);
    expect(h.err(await h.call("browser_open", { ...base, extensionIds: nine })).message).toContain(
      "at most 8",
    );
    expect(h.err(await h.call("browser_open", { ...base, extensionIds: [7] })).code).toBe(
      "invalid_arguments",
    );
    expect(h.log.opens).toHaveLength(0);
  });

  test("valid ids are forwarded to browser.open", async () => {
    const h = harness();
    h.meta(
      await h.call("browser_open", {
        url: "https://a.test/",
        allow: ["*"],
        extensionIds: ["ext-a", "ext-b"],
      }),
    );
    expect(h.log.opens[0]?.extensionIds).toEqual(["ext-a", "ext-b"]);
    await h.handler.close();
  });
});
