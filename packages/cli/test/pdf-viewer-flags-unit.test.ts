// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseBrowse } from "../src/browse-args.ts";
import { openSession } from "../src/browse-open.ts";
import { harness } from "./mcp-harness.ts";

const saved = { ...process.env };
afterEach(() => {
  for (const key of ["BELLJAR_RUNTIME_DIR", "BELLJAR_API_KEY", "BELLJAR_ENDPOINT"]) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

/** Runs `belljar browse open` against a fake daemon that records the create body and refuses it. */
async function createBodyFor(extraArgs: readonly string[]): Promise<Record<string, unknown>> {
  const bodies: Record<string, unknown>[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      bodies.push((await req.json()) as Record<string, unknown>);
      return Response.json({ error: { code: "unauthorized", message: "fake refusal" } }, { status: 403 });
    },
  });
  const runtimeDir = mkdtempSync(join(tmpdir(), "belljar-pdf-flag-"));
  const output: string[] = [];
  const { log, error } = console;
  console.log = console.error = (...a: unknown[]) => output.push(a.map(String).join(" "));
  try {
    process.env.BELLJAR_RUNTIME_DIR = runtimeDir;
    process.env.BELLJAR_API_KEY = "belljar_sk_pdf_viewer_flag_unit_0123456789";
    const request = parseBrowse([
      "open",
      "https://example.org/report.pdf",
      "--endpoint",
      `http://127.0.0.1:${server.port}`,
      "--json",
      ...extraArgs,
    ]);
    if (typeof request === "number") throw new Error(`expected BrowseRequest, got exit ${request}`);
    expect(await openSession(request)).not.toBe(0);
    expect(output.join("\n")).toContain("unauthorized");
    expect(bodies).toHaveLength(1);
    return bodies[0] as Record<string, unknown>;
  } finally {
    Object.assign(console, { log, error });
    await server.stop(true);
    rmSync(runtimeDir, { recursive: true, force: true });
  }
}

describe("PDF viewer toggle on the CLI and MCP surfaces", () => {
  test("browse open --no-pdf-viewer sends top-level enablePdfViewer: false without overriding renderProfile", async () => {
    const off = await createBodyFor(["--no-pdf-viewer"]);
    expect(off.enablePdfViewer).toBe(false);
    expect(off).not.toHaveProperty("renderProfile");
    const stock = await createBodyFor([]);
    expect(stock).not.toHaveProperty("enablePdfViewer");
    expect(stock).not.toHaveProperty("renderProfile");
  });

  test("browser_open advertises enablePdfViewer and passes it to browser.open only when given", async () => {
    const h = harness();
    const open = (await h.tools()).find((t) => t.name === "browser_open");
    const properties = open?.inputSchema.properties as Record<string, { type?: string }>;
    expect(properties.enablePdfViewer?.type).toBe("boolean");

    h.meta(await h.call("browser_open", { url: "https://a.test/", allow: ["*"], enablePdfViewer: false }));
    h.meta(await h.call("browser_open", { url: "https://a.test/", allow: ["*"] }));
    expect(h.log.opens[0]?.enablePdfViewer).toBe(false);
    expect(h.log.opens[0]?.enableDownloads).toBe(true);
    expect(h.log.opens[1]).not.toHaveProperty("enablePdfViewer");
  });
});
