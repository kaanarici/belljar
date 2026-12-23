// SPDX-License-Identifier: Apache-2.0
// `belljar trace` and `view` of a signed recording: whose signature counts, and what one that was changed is worth.
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sha256Hex } from "@belljar/contracts";
import { generateReceiptSigningKeyPair } from "@belljar/sdk";
import { handmade } from "../../runtime/test/trace-fixture.ts";
import { run, scratch } from "./cli-harness.ts";

const dir = scratch();
const ITEMS = { items: [{ id: 1, name: "widget" }] };
const site = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json(ITEMS) });
afterAll(() => site.stop(true));

async function recorded(traceId: string) {
  const keys = generateReceiptSigningKeyPair();
  const recording = handmade({ traceId, startUrl: site.url.href });
  recording.asked(`${site.url.origin}/v1/items`, { responseBody: ITEMS });
  const signed = await recording.sign(keys.privateKeyPem);
  const [file, key] = [join(dir, `${traceId}.belljartrace`), join(dir, `${traceId}.pem`)];
  writeFileSync(file, signed.ndjson);
  writeFileSync(key, keys.publicKeyPem);
  return { signed, file, key };
}
const json = async (...args: string[]) => {
  const { code, out } = await run([...args, "--json"]);
  return { exit: code, ...JSON.parse(out) };
};

describe("belljar trace", () => {
  test("compiles one whose signer was named, or if that was waived", async () => {
    const { file, key } = await recorded("compile-1");
    const out = join(dir, "workflow.ts");
    const unpinned = { exit: 1, ok: false, code: "unpinned_trace_key" };
    expect(await json("trace", "compile", file)).toMatchObject(unpinned);
    const pinned = ["--public-key", key, "--out", out, "--fn", "fetchItems"];
    expect(await json("trace", "compile", file, ...pinned)).toMatchObject({
      ...{ exit: 0, traceId: "compile-1", keyPinned: true, outPath: out },
    });
    expect(readFileSync(out, "utf8")).toContain("export function fetchItems(");
    expect(await json("trace", "compile", file, "--allow-unpinned")).toMatchObject({
      ...{ exit: 0, keyPinned: false },
    });
    // Somebody else's key, and a folder.
    const { key: other } = await recorded("other");
    for (const wrong of [other, dir])
      expect((await json("trace", "compile", file, "--public-key", wrong)).exit).toBe(1);
  });

  test("replays one, and refuses one that was changed or may not reach its site", async () => {
    const { signed, file, key } = await recorded("replay-1");
    const allow = ["--allow", site.url.origin, "--allow-loopback-egress"];
    const replay = (path: string, ...flags: string[]) =>
      json("trace", "replay", path, "--public-key", key, ...flags);
    expect(await replay(file, ...allow)).toMatchObject({
      ...{ exit: 0, traceId: "replay-1", keyPinned: true, httpReplayCount: 1, stepsExecuted: 1 },
    });
    const changed = join(dir, "changed");
    writeFileSync(changed, signed.ndjson.replace("widget", "gadget"));
    expect(await replay(changed, ...allow)).toMatchObject({ exit: 1, code: "signature_invalid" });
    expect(await replay(file)).toMatchObject({ exit: 1, code: "allow_required" });
    expect(await replay(file, "--allow", "https://a.test")).toMatchObject({ exit: 1, ok: false });
    expect(await replay(file, ...allow, "--param", "novalue")).toMatchObject({
      exit: 1,
      code: "bad_request",
    });
  });
});

describe("belljar view of a trace that a server keeps", () => {
  const key = join(dir, "api.key");
  writeFileSync(key, "test-api-key-123\n", { mode: 0o600 });
  const out = join(dir, "view.html");

  test("shows the latest or the one that was named, unless it was changed", async () => {
    const [older, newer] = [await recorded("older"), await recorded("newer")];
    // What a router calls a session is random letters, and can start as an option does.
    const dashed = `--${"aB3_-x9Z".repeat(20)}`;
    let change = (ndjson: string) => ndjson;
    await using server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const { pathname } = new URL(req.url);
        if (req.headers.get("authorization") !== "Bearer test-api-key-123")
          return Response.json({ error: { code: "unauthorized" } }, { status: 401 });
        if (/^\/v1\/leases\/(lh-1|--(aB3_-x9Z){20})\/traces$/.test(pathname))
          return Response.json({
            traces: [
              { traceId: "newer", stoppedAtMs: 200 },
              { traceId: "older", stoppedAtMs: 100 },
            ],
          });
        const { signed } = pathname.endsWith("/newer") ? newer : older;
        const headers = { "x-belljar-trace-sha256": sha256Hex(signed.ndjson) };
        return new Response(change(signed.ndjson), { headers });
      },
    });
    const view = (target: string) =>
      run(["view", target, "--out", out, "--endpoint", server.url.origin, "--api-key-file", key]);
    expect((await view("lh-1")).code).toBe(0);
    expect(readFileSync(out, "utf8")).toContain("lh-1:newer.belljartrace");
    expect((await view("lh-1:older")).code).toBe(0);
    expect(readFileSync(out, "utf8")).toContain("lh-1:older.belljartrace");
    for (const target of [dashed, `${dashed}:older`]) {
      expect((await view(target)).code).toBe(0);
      expect(readFileSync(out, "utf8")).toContain(`${dashed}:${target === dashed ? "newer" : "older"}`);
    }
    const typo = await run(["view", "lh-1", "--endpiont", server.url.origin]);
    expect([typo.code, typo.out.includes("--endpiont")]).toEqual([1, true]);
    change = (ndjson) => ndjson.replace("widget", "gadget");
    const { code, out: said } = await view("lh-1:older");
    expect([code, said.includes("signature_invalid")]).toEqual([1, true]);
  });

  test("asks no server for what looks like a file", async () => {
    const env = { BELLJAR_ENDPOINT: "http://127.0.0.1:1", BELLJAR_API_KEY: "secret" };
    for (const [target, says] of [
      ["./does-not-exist.belljartrace", "File not found"],
      [":only-trace-id", "File not found"],
      ["lh-1:not a name", "Invalid traceId"],
    ] as const) {
      const { code, out: said } = await run(["view", target], env);
      expect([target, code, said.includes(says)]).toEqual([target, 1, true]);
    }
    expect(existsSync(join(process.cwd(), "does-not-exist.belljartrace"))).toBe(false);
  });
});
