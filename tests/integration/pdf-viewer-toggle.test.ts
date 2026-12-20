// SPDX-License-Identifier: Apache-2.0
// A direct application/pdf navigation (no Content-Disposition) opens Chrome's PDF viewer by default and
// downloads the exact bytes with enablePdfViewer: false, locally and through a daemon. Real Chrome.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { startDaemon } from "@belljar/daemon";
import { type BrowserSession, createBrowser } from "@belljar/sdk";

const API_KEY = "belljar_sk_pdf_viewer_toggle_0123456789ab";
const PDF = Buffer.from(
  "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n" +
    "3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n",
);
const PDF_SHA = createHash("sha256").update(PDF).digest("hex");
/** Long enough for Chrome to finish a ~250 byte loopback download; the default path must still be empty. */
const SETTLE_MS = 3_000;

/** Every process descended from this test process (local Chrome and the in-process daemon's Chrome). */
function descendantPids(root = process.pid): number[] {
  const children = new Map<number, number[]>();
  for (const line of execFileSync("ps", ["-A", "-o", "pid=,ppid=,comm="], { encoding: "utf8" }).split("\n")) {
    const [pid, ppid, comm] = line.trim().split(/\s+/);
    // The `ps` reading this table is our child too.
    if (pid && ppid && comm !== "ps")
      children.set(Number(ppid), [...(children.get(Number(ppid)) ?? []), Number(pid)]);
  }
  const out: number[] = [];
  const stack = [root];
  while (stack.length > 0) {
    for (const child of children.get(stack.pop() ?? 0) ?? []) {
      out.push(child);
      stack.push(child);
    }
  }
  return out;
}

async function until<T>(read: () => Promise<T>, done: (v: T) => boolean, label: string): Promise<T> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`${label}: ${JSON.stringify(value)}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

/**
 * Navigates to the PDF and returns the navigation outcome. The viewer loads it ("ok"); a download aborts the
 * navigation ("source_blocked", net::ERR_ABORTED).
 */
async function navigateToPdf(session: BrowserSession, url: string): Promise<string> {
  const nav = await session.goto(url, { waitUntil: "load", timeoutMs: 15_000, throwOnRefusal: false });
  return nav.receipt.outcome;
}

describe("enablePdfViewer toggle (real Chrome)", () => {
  let site: ReturnType<typeof Bun.serve>;
  let origin = "";
  let pdfHits = 0;
  let daemon: ReturnType<typeof startDaemon>;
  const baselinePids = new Set<number>();

  beforeAll(() => {
    for (const pid of descendantPids()) baselinePids.add(pid);
    site = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        if (new URL(req.url).pathname !== "/report.pdf") return new Response("not found", { status: 404 });
        pdfHits += 1;
        return new Response(PDF, {
          headers: { "content-type": "application/pdf", "cache-control": "no-store" },
        });
      },
    });
    origin = `http://127.0.0.1:${site.port}`;
    daemon = startDaemon({
      nodeId: "node-pdf-viewer",
      hostname: "127.0.0.1",
      port: 0,
      localProviderOptions: { warmPoolSize: 0, maxConcurrent: 1 },
      apiKeys: [
        {
          keyId: "k-pdf-viewer",
          key: API_KEY,
          principalId: "tenant-pdf-viewer",
          capabilityCeiling: "full",
          allowPublicInternet: false,
          allowAnyLoopback: true,
        },
      ],
    });
  });

  afterAll(async () => {
    await daemon?.close();
    await site?.stop(true);
    const leaked = descendantPids().filter((pid) => !baselinePids.has(pid));
    expect(leaked).toEqual([]);
  }, 30_000);

  test("local default keeps the PDF viewer: the PDF is fetched but nothing is downloaded", async () => {
    const browser = createBrowser({ warmPoolSize: 0, maxConcurrent: 1 });
    try {
      const session = await browser.open({ allow: [origin], enableDownloads: true });
      const hitsBefore = pdfHits;
      expect(await navigateToPdf(session, `${origin}/report.pdf`)).toBe("ok");
      expect(pdfHits).toBeGreaterThan(hitsBefore);
      await new Promise((r) => setTimeout(r, SETTLE_MS));
      expect(session.downloads()).toEqual([]);
      expect(await session.listDownloads()).toEqual([]);
      await session.close();
    } finally {
      await browser.close();
    }
    expect(browser.liveTrackedPids).toEqual([]);
  }, 60_000);

  test("local enablePdfViewer: false downloads the exact PDF bytes", async () => {
    const browser = createBrowser({ warmPoolSize: 0, maxConcurrent: 1 });
    try {
      const session = await browser.open({ allow: [origin], enableDownloads: true, enablePdfViewer: false });
      expect(await navigateToPdf(session, `${origin}/report.pdf`)).toBe("source_blocked");
      const receipt = await session.waitForDownload(15_000);
      expect(receipt.sha256).toBe(PDF_SHA);
      expect(receipt.suggestedFilename).toBe("report.pdf");
      expect(receipt.state).toBe("completed");
      expect(readFileSync(receipt.filePath)).toEqual(PDF);
      const listed = await session.listDownloads();
      expect(listed.map((d) => d.sha256)).toEqual([PDF_SHA]);
      await session.close();
    } finally {
      await browser.close();
    }
    expect(browser.liveTrackedPids).toEqual([]);
  }, 60_000);

  test("remote daemon: default views the PDF, enablePdfViewer: false downloads it byte for byte", async () => {
    const browser = createBrowser({ endpoint: daemon.origin, apiKey: API_KEY });
    try {
      const viewer = await browser.open({ allow: [origin], enableDownloads: true, ttlMs: 60_000 });
      const hitsBefore = pdfHits;
      expect(await navigateToPdf(viewer, `${origin}/report.pdf`)).toBe("ok");
      expect(pdfHits).toBeGreaterThan(hitsBefore);
      await new Promise((r) => setTimeout(r, SETTLE_MS));
      expect(await viewer.listDownloads()).toEqual([]);
      await viewer.close();

      const session = await browser.open({
        allow: [origin],
        enableDownloads: true,
        enablePdfViewer: false,
        ttlMs: 60_000,
      });
      expect(await navigateToPdf(session, `${origin}/report.pdf`)).toBe("source_blocked");
      const listed = await until(
        () => session.listDownloads(),
        (d) => d.length === 1,
        "one PDF download on the daemon",
      );
      expect(listed[0]?.sha256).toBe(PDF_SHA);
      expect(listed[0]?.suggestedFilename).toBe("report.pdf");
      const file = await session.downloadFile(listed[0]?.filename ?? "");
      expect(file.sha256).toBe(PDF_SHA);
      expect(Buffer.from(file.data ?? new Uint8Array())).toEqual(PDF);
      await session.close();
    } finally {
      await browser.close();
    }
  }, 90_000);
});
