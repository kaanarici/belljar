// SPDX-License-Identifier: Apache-2.0
// Zero-Chrome unit tests for Phase 2C CLI/MCP: --engine-label, browser_open engineLabel, chromeFlavorWarning.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseBrowse } from "../src/browse-args.ts";
import { openSession } from "../src/browse-open.ts";
import { chromeFlavorWarning } from "../src/doctor.ts";
import { harness } from "./mcp-harness.ts";

const saved = { ...process.env };
afterEach(() => {
  for (const key of ["BELLJAR_RUNTIME_DIR", "BELLJAR_API_KEY", "BELLJAR_ENDPOINT"]) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

describe("CLI browse open --engine-label", () => {
  test("forwards valid engineLabel in POST /v1/leases and rejects invalid label locally with exact exit code", async () => {
    const bodies: Record<string, unknown>[] = [];
    const logs: string[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return Response.json({ error: { code: "unauthorized", message: "fake refusal" } }, { status: 403 });
    }) as typeof globalThis.fetch;
    const runtimeDir = mkdtempSync(join(tmpdir(), "belljar-engine-label-"));
    const { log, error } = console;
    console.log = (...args: unknown[]) => logs.push(args.join(" "));
    console.error = (...args: unknown[]) => logs.push(args.join(" "));
    try {
      process.env.BELLJAR_RUNTIME_DIR = runtimeDir;
      process.env.BELLJAR_API_KEY = "belljar_sk_engine_label_unit_0123456789";

      const validReq = parseBrowse([
        "open",
        "https://example.org",
        "--endpoint",
        "http://127.0.0.1:41235",
        "--engine-label",
        "custom-1",
        "--json",
      ]);
      if (typeof validReq === "number") throw new Error(`parse exit ${validReq}`);
      expect(await openSession(validReq)).toBe(3);

      logs.length = 0;
      const invalidReq = parseBrowse([
        "open",
        "https://example.org",
        "--endpoint",
        "http://127.0.0.1:41235",
        "--engine-label",
        "bad label!",
        "--json",
      ]);
      if (typeof invalidReq === "number") throw new Error(`parse exit ${invalidReq}`);
      expect(await openSession(invalidReq)).toBe(1);
      expect(logs.join("\n")).toContain("--engine-label");
    } finally {
      globalThis.fetch = origFetch;
      Object.assign(console, { log, error });
      rmSync(runtimeDir, { recursive: true, force: true });
    }
    expect(bodies).toHaveLength(1);
    expect(bodies[0]?.engineLabel).toBe("custom-1");
  });
});

describe("MCP browser_open engineLabel", () => {
  test("schema advertises engineLabel, rejects invalid labels before opening browser, forwards valid label", async () => {
    const h = harness();
    const open = (await h.tools()).find((t) => t.name === "browser_open");
    const props = (open?.inputSchema.properties ?? {}) as Record<string, { type?: string }>;
    expect(props.engineLabel?.type).toBe("string");

    const bad = await h.call("browser_open", {
      url: "https://a.test/",
      allow: ["*"],
      engineLabel: "bad/label",
    });
    expect(h.err(bad).message).toContain("Invalid engineLabel");
    expect(h.log.opens).toHaveLength(0);

    h.meta(
      await h.call("browser_open", {
        url: "https://a.test/",
        allow: ["*"],
        engineLabel: "patched-chromium-136",
      }),
    );
    expect(h.log.opens[0]?.engineLabel).toBe("patched-chromium-136");
    await h.handler.close();
  });
});

describe("doctor chromeFlavorWarning", () => {
  test("suppresses warning only when a valid engineLabel is set while keeping warning for invalid/unlabelled Chromium", () => {
    expect(chromeFlavorWarning("/usr/bin/chromium-browser")).toContain("Chromium");
    expect(chromeFlavorWarning("/usr/bin/chromium-browser", "   ")).toContain("Chromium");
    expect(chromeFlavorWarning("/usr/bin/chromium-browser", "bad label!")).toContain("Chromium");
    expect(chromeFlavorWarning("/usr/bin/chromium-browser", "patched-chromium-136")).toBeNull();
    expect(chromeFlavorWarning("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")).toBeNull();
  });
});
