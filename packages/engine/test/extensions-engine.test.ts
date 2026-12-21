import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import type net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RenderProfile } from "@belljar/contracts";
import { ExtensionValidationError, packZipEntries } from "@belljar/contracts/extensions";
import {
  assertSafeChromeExtraArgs,
  buildChromeArgs,
  ChromeArgRejectedError,
  isProcessAlive,
} from "../src/chrome.ts";
import { packExtensionDir, stageExtensionSource } from "../src/extensions.ts";
import { LocalLeaseProvider } from "../src/pool.ts";

const FLAG = "--enable-unsafe-extension-debugging";
const base = { renderProfile: { mode: "headless-new" as const }, proxyPort: 4321 };
const enc = (s: string) => new TextEncoder().encode(s);

function writeExtensionDir(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "belljar-ext-src-"));
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(join(dir, rel, ".."), { recursive: true });
    writeFileSync(join(dir, rel), body);
  }
  return dir;
}

const stagedTempDirs = () =>
  new Set(
    readdirSync(tmpdir()).filter((n) => n.startsWith("belljar-ext-") && !n.startsWith("belljar-ext-src-")),
  );

describe("confined MV3 extensions: launch flags and staging", () => {
  test("extension debugging switch is reserved and only Belljar can enable it", () => {
    expect(() => assertSafeChromeExtraArgs([FLAG])).toThrow(ChromeArgRejectedError);
    expect(() => assertSafeChromeExtraArgs(["-ENABLE-UNSAFE-EXTENSION-DEBUGGING"])).toThrow(
      ChromeArgRejectedError,
    );
    expect(buildChromeArgs(base, "/tmp/profile")).not.toContain(FLAG);
    expect(buildChromeArgs({ ...base, enableExtensions: false }, "/tmp/profile")).not.toContain(FLAG);
    expect(buildChromeArgs({ ...base, enableExtensions: true }, "/tmp/profile")).toContain(FLAG);
  });

  test("packExtensionDir refuses symlinks inside the extension", () => {
    const dir = writeExtensionDir({
      "manifest.json": JSON.stringify({ manifest_version: 3, name: "x", version: "1" }),
    });
    try {
      symlinkSync("/etc/hosts", join(dir, "leak.txt"));
      expect(() => packExtensionDir(dir)).toThrow("extension_symlink_refused");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("stageExtensionSource refuses MV2 and the proxy permission without leaving temp dirs", () => {
    const before = stagedTempDirs();
    const mv2 = writeExtensionDir({
      "manifest.json": JSON.stringify({ manifest_version: 2, name: "old", version: "1" }),
    });
    try {
      expect(() => stageExtensionSource(mv2)).toThrow(ExtensionValidationError);
    } finally {
      rmSync(mv2, { recursive: true, force: true });
    }
    const proxyZip = packZipEntries([
      {
        path: "manifest.json",
        data: enc(JSON.stringify({ manifest_version: 3, name: "p", version: "1", permissions: ["proxy"] })),
      },
    ]);
    expect(() => stageExtensionSource(proxyZip)).toThrow("blocked_permission:proxy");
    expect(stagedTempDirs()).toEqual(before);
  });

  test("staged snapshot is private (0700 dirs, 0600 files) and cleanup is idempotent", () => {
    const src = writeExtensionDir({
      "manifest.json": JSON.stringify({ manifest_version: 3, name: "ok", version: "1.2" }),
      "lib/a.js": "1",
      ".DS_Store": "junk",
    });
    try {
      const staged = stageExtensionSource(src);
      expect(staged.manifest.name).toBe("ok");
      expect(statSync(staged.dir).mode & 0o777).toBe(0o700);
      expect(statSync(join(staged.dir, "lib")).mode & 0o777).toBe(0o700);
      expect(statSync(join(staged.dir, "lib/a.js")).mode & 0o777).toBe(0o600);
      expect(readdirSync(staged.dir).sort()).toEqual(["lib", "manifest.json"]);
      staged.cleanup();
      staged.cleanup();
      expect(() => statSync(staged.dir)).toThrow();
    } finally {
      rmSync(src, { recursive: true, force: true });
    }
  });
});

describe("confined MV3 extensions: real Chrome lease", () => {
  let allowed: http.Server;
  let blocked: http.Server;
  let allowedOrigin: string;
  let blockedOrigin: string;
  const allowedHits: string[] = [];
  const blockedHits: string[] = [];

  beforeAll(async () => {
    allowed = http.createServer((req, res) => {
      allowedHits.push(req.url ?? "");
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end('<!doctype html><html><body><h1 id="title">ext-page</h1></body></html>');
    });
    blocked = http.createServer((req, res) => {
      blockedHits.push(req.url ?? "");
      res.writeHead(200, { "access-control-allow-origin": "*" });
      res.end("leaked");
    });
    for (const s of [allowed, blocked]) {
      s.listen(0, "127.0.0.1");
      await once(s, "listening");
    }
    allowedOrigin = `http://127.0.0.1:${(allowed.address() as net.AddressInfo).port}`;
    blockedOrigin = `http://127.0.0.1:${(blocked.address() as net.AddressInfo).port}`;
  });

  afterAll(async () => {
    for (const s of [allowed, blocked]) await new Promise<void>((r) => s.close(() => r()));
  });

  test("loads into a cold, isolated context; content script runs; extension egress stays confined", async () => {
    const src = writeExtensionDir({
      "manifest.json": JSON.stringify({
        manifest_version: 3,
        name: "belljar-confined-test",
        version: "1.0.0",
        host_permissions: ["http://127.0.0.1/*"],
        background: { service_worker: "sw.js" },
        content_scripts: [{ matches: ["http://127.0.0.1/*"], js: ["content.js"] }],
      }),
      "sw.js": `fetch(${JSON.stringify(`${allowedOrigin}/sw-ping`)}).catch(() => {});
fetch(${JSON.stringify(`${blockedOrigin}/sw-exfil`)}).catch(() => {});`,
      "content.js": `document.documentElement.setAttribute("data-belljar-mv3", "confined-ok");
fetch(${JSON.stringify(`${blockedOrigin}/content-exfil`)}, { mode: "no-cors" }).catch(() => {});`,
    });
    const staged = stageExtensionSource(src);
    rmSync(src, { recursive: true, force: true });
    const renderProfile: RenderProfile = {
      mode: "headless-new",
      viewport: { width: 1280, height: 720 },
      locale: "en-US",
    };
    const provider = new LocalLeaseProvider({
      warmPoolSize: 1,
      maxConcurrent: 2,
      defaultRenderProfile: renderProfile,
    });
    let reapedPid: number | undefined;
    try {
      await provider.warmup(renderProfile, 1);
      expect(provider.warmCount).toBe(1);
      const deadline = Date.now() + 20_000;
      const pending = await provider.acquire(
        {
          principalId: "principal-ext",
          engineDigest: provider.engineInfo.digest,
          renderProfile,
          egressPolicy: { allowLoopbackOrigins: [allowedOrigin] },
          deadlineMs: deadline,
          reusePrincipalSlot: true,
          stagedExtensionDirs: [staged.dir],
        },
        "req-ext-1",
        deadline,
      );
      expect(pending.ok).toBe(true);
      if (!pending.ok) return;
      const { lease, receipt } = await provider.ready(pending);
      expect(receipt.bootMode).toBe("cold_spawn");
      expect(provider.warmCount).toBe(1);

      const control = await provider.openControl(lease, "interact");
      const nav = await control.navigate(`${allowedOrigin}/`, { waitUntil: "load" });
      expect(nav.receipt.outcome).toBe("ok");
      expect(await control.waitForSelector('[data-belljar-mv3="confined-ok"]', 5_000)).toBe(true);
      expect(
        await control.evaluateIsolated<string | null>(
          'document.documentElement.getAttribute("data-belljar-mv3")',
        ),
      ).toBe("confined-ok");

      const until = Date.now() + 5_000;
      const refusedUrls = () =>
        control
          .networkReceipts()
          .filter((r) => !r.allowed && r.url.startsWith(blockedOrigin))
          .map((r) => new URL(r.url).pathname);
      while (Date.now() < until && !(allowedHits.includes("/sw-ping") && refusedUrls().length >= 2)) {
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(allowedHits).toContain("/sw-ping");
      expect(refusedUrls().sort()).toEqual(["/content-exfil", "/sw-exfil"]);
      expect(blockedHits).toEqual([]);

      const retired = await provider.end(lease.leaseId, lease.generation, "completed");
      reapedPid = retired.reapedPid;
      expect(reapedPid).toBeDefined();
    } finally {
      await provider.close();
      staged.cleanup();
    }
    await new Promise((r) => setTimeout(r, 100));
    if (reapedPid !== undefined) expect(isProcessAlive(reapedPid)).toBe(false);
    expect(provider.liveTrackedPids).toEqual([]);
    expect(() => statSync(staged.dir)).toThrow();
  }, 60_000);
});
