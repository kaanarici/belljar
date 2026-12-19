// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CdpTransport, HostEgressBroker, QuietBrowserControl, QuietCdpClient } from "@belljar/engine";
import { type CdpGatewaySocket, createCdpGateway } from "../src/cdp-gateway.ts";
import { CDP_FORBIDDEN_ERROR_CODE, evaluateCdpPolicy } from "../src/policy.ts";

const scratchDirs: string[] = [];
afterEach(() => {
  for (const dir of scratchDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function createFakeGateway(allowedDownloadDir?: string) {
  const upstreamCalls: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const auditEvents: Array<{ type: string; method?: string; reason?: string }> = [];
  const sentFrames: Array<Record<string, unknown>> = [];
  let onMessage: ((raw: string) => void) | null = null;
  const transport: CdpTransport = {
    send(raw) {
      const req = JSON.parse(raw) as { id: number; method: string; params?: Record<string, unknown> };
      upstreamCalls.push({ method: req.method, params: req.params });
      let result: Record<string, unknown> = {};
      if (req.method === "Target.getTargets") {
        result = { targetInfos: [{ targetId: "t1", type: "page", title: "Test", url: "about:blank" }] };
      } else if (req.method === "Target.getTargetInfo") {
        result = { targetInfo: { targetId: "t1", type: "page", title: "Test", url: "about:blank" } };
      } else if (req.method === "Browser.getVersion") {
        result = { product: "Chrome/159.0.0.0", userAgent: "TestUA", protocolVersion: "1.3" };
      }
      queueMicrotask(() => onMessage?.(JSON.stringify({ id: req.id, result })));
    },
    onMessage(handler) {
      onMessage = handler;
    },
    onClose() {},
    close() {},
  };
  const cdp = new QuietCdpClient(transport);
  const broker = await HostEgressBroker.start();
  const control = await QuietBrowserControl.attach({
    leaseId: "lease-drag-test",
    principalId: "tenant-drag",
    generation: 1,
    capability: "full",
    role: "owner",
    deadlineMs: Date.now() + 60_000,
    cdp,
    sessionId: "sess-1",
    preEnabled: true,
    broker,
    egressPolicy: {},
    readiness: {
      leaseId: "lease-drag-test",
      generation: 1,
      bootMode: "cold_spawn",
      isolationClass: "process_single_use",
      engineVersion: "159.0.0.0",
      engineDigest: "sha256:test",
      reboundAtMs: 0,
      phases: { queueMs: 0, allocateMs: 1, rebindMs: 1, contextMs: 1, totalReadyMs: 3 },
    },
    assertActive: () => {},
  });
  const socket: CdpGatewaySocket = {
    send(data) {
      sentFrames.push(JSON.parse(data) as Record<string, unknown>);
    },
    close() {},
  };

  const gateway = await createCdpGateway({
    control,
    leaseId: "lease-drag-test",
    generation: 1,
    role: "owner",
    verifyActive: () => ({ ok: true }),
    ...(allowedDownloadDir ? { allowedDownloadDir } : {}),
    onAudit: (ev) => auditEvents.push(ev),
  });
  gateway.attachSocket(socket, "owner");
  upstreamCalls.length = 0;

  return {
    gateway,
    socket,
    upstreamCalls,
    auditEvents,
    sentFrames,
    close: async () => {
      gateway.close();
      await control.close();
      await broker.close();
    },
  };
}

describe("CDP bridge drag/file-drop & intercept policy enforcement", () => {
  test("bridge rejects Input.dispatchDragEvent carrying data.files and forwards nothing upstream", async () => {
    const ctx = await createFakeGateway("/tmp/belljar-lease-dl");
    try {
      await ctx.gateway.handleMessage(
        ctx.socket,
        JSON.stringify({
          id: 1,
          method: "Input.dispatchDragEvent",
          params: {
            type: "drop",
            x: 100,
            y: 100,
            data: { items: [], files: ["/etc/passwd"] },
          },
        }),
      );

      expect(ctx.upstreamCalls).toEqual([]);
      expect(ctx.sentFrames).toHaveLength(1);
      expect(ctx.sentFrames[0]?.error).toMatchObject({ code: CDP_FORBIDDEN_ERROR_CODE });
      expect(
        ctx.auditEvents.some((e) => e.type === "cdp_denied" && e.method === "Input.dispatchDragEvent"),
      ).toBe(true);

      // Even a path inside allowedDownloadDir must not bypass DOM.setFileInputFiles via drag data.files.
      await ctx.gateway.handleMessage(
        ctx.socket,
        JSON.stringify({
          id: 2,
          method: "Input.dispatchDragEvent",
          params: {
            type: "dragEnter",
            x: 50,
            y: 50,
            data: { items: [], files: ["/tmp/belljar-lease-dl/secret.txt"] },
          },
        }),
      );
      expect(ctx.upstreamCalls).toEqual([]);
      expect(ctx.sentFrames[1]?.error).toMatchObject({ code: CDP_FORBIDDEN_ERROR_CODE });
    } finally {
      await ctx.close();
    }
  });

  test("evaluateCdpPolicy blocks file-carrying drag/intercept paths while allowing plain text drags", () => {
    const ownerOpts = { role: "owner" as const, allowedDownloadDir: "/tmp/lease-dl" };

    expect(
      evaluateCdpPolicy(
        "Input.dispatchDragEvent",
        { type: "drop", x: 1, y: 1, data: { items: [], files: ["/etc/passwd"] } },
        ownerOpts,
      ).allowed,
    ).toBe(false);
    expect(
      evaluateCdpPolicy(
        "Input.dispatchDragEvent",
        { type: "drop", x: 1, y: 1, data: { items: [], files: "/etc/passwd" } },
        ownerOpts,
      ).allowed,
    ).toBe(false);
    expect(
      evaluateCdpPolicy("Input.dispatchDragEvent", { type: "drop", x: 1, y: 1 }, ownerOpts).allowed,
    ).toBe(false);
    expect(
      evaluateCdpPolicy(
        "Input.dispatchDragEvent",
        {
          type: "drop",
          x: 1,
          y: 1,
          data: { items: [{ mimeType: "text/uri-list", data: "file:///etc/passwd" }] },
        },
        ownerOpts,
      ).allowed,
    ).toBe(false);

    // Non-file text drag still permitted.
    expect(
      evaluateCdpPolicy(
        "Input.dispatchDragEvent",
        {
          type: "drop",
          x: 1,
          y: 1,
          data: { items: [{ mimeType: "text/plain", data: "hello" }], files: [] },
        },
        ownerOpts,
      ),
    ).toEqual({ allowed: true, targetScope: "session" });

    // Other file-carrying / drag / request intercept paths are blocked.
    expect(evaluateCdpPolicy("Input.setInterceptDrags", { enabled: true }, ownerOpts).allowed).toBe(false);
    expect(
      evaluateCdpPolicy("Page.handleFileChooser", { action: "accept", files: ["/etc/passwd"] }, ownerOpts)
        .allowed,
    ).toBe(false);
    expect(evaluateCdpPolicy("DOM.getFileInfo", { objectId: "obj-1" }, ownerOpts).allowed).toBe(false);
    expect(
      evaluateCdpPolicy("Network.setRequestInterception", { patterns: [{ urlPattern: "*" }] }, ownerOpts)
        .allowed,
    ).toBe(false);
    expect(
      evaluateCdpPolicy("Network.continueInterceptedRequest", { interceptionId: "i1" }, ownerOpts).allowed,
    ).toBe(false);
  });

  test("DOM.setFileInputFiles rejects symlink escape pointing outside allowedDownloadDir", () => {
    const root = mkdtempSync(join(tmpdir(), "bj-drag-symlink-"));
    scratchDirs.push(root);
    const allowedDir = join(root, "lease-dl");
    const outsideDir = join(root, "outside");
    const outsideFile = join(outsideDir, "secret.txt");
    const escapedLink = join(allowedDir, "link.txt");
    const safeFile = join(allowedDir, "ok.txt");
    mkdirSync(allowedDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(outsideFile, "secret");
    writeFileSync(safeFile, "ok");
    symlinkSync(outsideFile, escapedLink);

    expect(
      evaluateCdpPolicy(
        "DOM.setFileInputFiles",
        { files: [escapedLink] },
        { role: "owner", allowedDownloadDir: allowedDir },
      ).allowed,
    ).toBe(false);
    expect(
      evaluateCdpPolicy(
        "DOM.setFileInputFiles",
        { files: [safeFile] },
        { role: "owner", allowedDownloadDir: allowedDir },
      ).allowed,
    ).toBe(true);
  });
});
