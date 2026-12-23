// SPDX-License-Identifier: Apache-2.0
// The MCP tools `browser_trace` and `browser_trace_replay`, with a made-up session.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Hex } from "@belljar/contracts";
import {
  type BelljarBrowser,
  type BrowserSession,
  generateReceiptSigningKeyPair,
  type PageSnapshot,
} from "@belljar/sdk";
import type { SessionTraceHandle, SignedTrace } from "@belljar/sdk/internal";
import { handmade } from "../../runtime/test/trace-fixture.ts";
import { createMcpHandler } from "../src/mcp-server.ts";

async function buildSignedBrowserTrace(
  traceId = "trace-browser-1",
  url = "https://app.example.test/home",
  record?: (recording: ReturnType<typeof handmade>) => void,
) {
  const keys = generateReceiptSigningKeyPair();
  const recording = handmade({ traceId, startUrl: url });
  recording.went(url);
  record?.(recording);
  return { signed: await recording.sign(keys.privateKeyPem), keys };
}

function fakeTraceSession(
  signed: SignedTrace,
  opts: {
    startDelayMs?: number;
    startFail?: Error;
    onAct?: () => void;
  } = {},
) {
  const snap: PageSnapshot = {
    url: "https://app.example.test/home",
    title: "Home",
    snapshotId: 1,
    diffMode: "full",
    tree: 'heading "Home"',
    nodes: {},
    webMcpTools: [],
  } as unknown as PageSnapshot;
  let active = false;
  let gotoCalls = 0;
  let actCalls = 0;
  const fileSha = sha256Hex(Buffer.from(signed.ndjson, "utf8"));
  const session = {
    lease: { leaseId: "lease-trace-1", generation: 1, deadlineMs: Date.now() + 60_000, principalId: "p1" },
    capabilities: () => ({
      transport: "remote" as const,
      role: "owner" as const,
      capability: "full" as const,
      readOnly: false,
      secretTripwire: true,
      features: {
        watch: { supported: true },
        traceRecording: { supported: true },
        screencastRecording: { supported: true },
        downloads: { supported: true },
        uploads: { supported: true },
        pdf: { supported: true },
        dialogs: { supported: true },
        cookies: { supported: false, reason: "remote_transport" as const },
        rawCdp: { supported: true },
        playwrightMode: { supported: true },
        liveView: { supported: true },
        handoff: { supported: true },
        profiles: { supported: false, reason: "remote_transport" as const },
        tabs: { supported: true },
        fork: { supported: true },
        humanize: { supported: true },
        requestHook: { supported: false, reason: "remote_transport" as const },
        secrets: { supported: true },
      },
    }),
    goto: async (url: string) => {
      gotoCalls += 1;
      return { url, finalUrl: url, status: 200, receipt: { ok: true, outcome: "ok" } };
    },
    snapshot: async () => snap,
    act: async () => {
      actCalls += 1;
      opts.onAct?.();
      return {
        ok: true,
        effect: "confirmed",
        url: snap.url,
        evidence: {},
      };
    },
    apiExchanges: () => [],
    exportApiSpec: async () => ({ endpoints: [] }),
    startTraceRecording: (startOpts?: { traceId?: string }): SessionTraceHandle => {
      let resolvedId = startOpts?.traceId ?? "";
      const ready = (async () => {
        if (opts.startDelayMs) await Bun.sleep(opts.startDelayMs);
        if (opts.startFail) throw opts.startFail;
        resolvedId = startOpts?.traceId ?? signed.traceId;
        active = true;
      })();
      ready.catch(() => {});
      return {
        get traceId() {
          return resolvedId;
        },
        startedAtMs: 1_700_000_000_000,
        ready,
        stop: async () => {
          await ready;
          active = false;
          return signed;
        },
      };
    },
    listTraces: async () => ({
      ...(active
        ? {
            active: {
              traceId: signed.traceId,
              startedAtMs: 1_700_000_000_000,
              droppedExchanges: 0,
              droppedEntries: 0,
              recordCredentialedGets: false,
            },
          }
        : {}),
      traces: [
        {
          traceId: signed.traceId,
          sha256: fileSha,
          bytes: Buffer.byteLength(signed.ndjson, "utf8"),
          entryCount: signed.entryCount,
          publicKeyPem: signed.publicKeyPem,
          droppedExchanges: 0,
          droppedEntries: 0,
          startedAtMs: 1_700_000_000_000,
          stoppedAtMs: 1_700_000_001_000,
          archived: false,
        },
      ],
    }),
    downloadTrace: async (traceId: string, destPath?: string, dlOpts?: { publicKeyPem?: string }) => {
      if (traceId !== signed.traceId) throw new Error("trace_not_found");
      const bytes = Buffer.from(signed.ndjson, "utf8");
      if (destPath) writeFileSync(destPath, bytes, { mode: 0o600 });
      return {
        traceId: signed.traceId,
        ndjson: signed.ndjson,
        sha256: fileSha,
        publicKeyPem: signed.publicKeyPem,
        keyPinned: dlOpts?.publicKeyPem !== undefined,
        bytes: bytes.byteLength,
        ...(destPath ? { path: destPath } : {}),
      };
    },
    isOver: async () => false,
    close: async () => ({ outcome: "ok" }),
  } as unknown as BrowserSession;
  return { session, getGotoCalls: () => gotoCalls, getActCalls: () => actCalls };
}

describe("traces over MCP", () => {
  test("MCP browser_trace and browser_trace_replay enforce outRoot confinement, 0600 mode, and pinning", async () => {
    const outDir = mkdtempSync(join(tmpdir(), "belljar-mcp-trace-"));
    const { signed, keys } = await buildSignedBrowserTrace("trace-mcp-1");
    const fake = fakeTraceSession(signed);
    const handler = createMcpHandler({
      isRemote: true,
      outputDir: outDir,
      createBrowser: () =>
        ({
          open: async () => fake.session,
          close: async () => {},
        }) as unknown as BelljarBrowser,
    });
    const callTool = async (id: number, name: string, args: Record<string, unknown>) =>
      (
        (await handler.handle({
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: { name, arguments: args },
        })) as { result: { isError?: boolean; content: Array<{ text: string }> } }
      ).result;
    try {
      const opened = await callTool(1, "browser_open", {
        url: "https://app.example.test/home",
        allow: ["https://app.example.test"],
      });
      expect(opened.isError).toBeUndefined();
      const { sessionId } = JSON.parse(opened.content[0]?.text ?? "{}") as { sessionId: string };

      const started = await callTool(2, "browser_trace", { sessionId, action: "start" });
      expect(started.isError).toBeUndefined();
      expect(JSON.parse(started.content[0]?.text ?? "{}")).toMatchObject({
        ok: true,
        active: true,
        traceId: "trace-mcp-1",
      });

      const escaped = await callTool(3, "browser_trace", {
        sessionId,
        action: "stop",
        outPath: "../escape.belljartrace",
      });
      expect(escaped.isError).toBe(true);
      expect(escaped.content[0]?.text).toContain("out_path_outside_root");

      // Dangling symlink at stop out path is refused WITHOUT losing the active trace.
      symlinkSync("/tmp/nonexistent-belljar-target", join(outDir, "dangling-stop.belljartrace"));
      const danglingStop = await callTool(31, "browser_trace", {
        sessionId,
        action: "stop",
        outPath: "dangling-stop.belljartrace",
      });
      expect(danglingStop.isError).toBe(true);
      expect(danglingStop.content[0]?.text).toContain("out_path_outside_root");

      const stopped = await callTool(4, "browser_trace", {
        sessionId,
        action: "stop",
        outPath: "saved.belljartrace",
      });
      expect(stopped.isError).toBeUndefined();
      const stopMeta = JSON.parse(stopped.content[0]?.text ?? "{}") as {
        ok: boolean;
        traceId: string;
        sha256: string;
        path: string;
      };
      expect(stopMeta.ok).toBe(true);
      expect(stopMeta.traceId).toBe("trace-mcp-1");
      expect(stopMeta.sha256).toBe(sha256Hex(Buffer.from(signed.ndjson, "utf8")));
      expect(statSync(stopMeta.path).mode & 0o777).toBe(0o600);

      const listed = await callTool(5, "browser_trace", { sessionId, action: "list" });
      expect(listed.isError).toBeUndefined();
      expect(JSON.parse(listed.content[0]?.text ?? "{}")).toMatchObject({ ok: true });

      const downloaded = await callTool(6, "browser_trace", {
        sessionId,
        action: "download",
        traceId: "trace-mcp-1",
        outPath: "dl.belljartrace",
      });
      expect(downloaded.isError).toBeUndefined();
      expect(JSON.parse(downloaded.content[0]?.text ?? "{}").sha256).toBe(stopMeta.sha256);
      expect(statSync(join(outDir, "dl.belljartrace")).mode & 0o777).toBe(0o600);

      // Existing file & dangling symlink on download both fail closed (never overwrite).
      const overwriteDl = await callTool(61, "browser_trace", {
        sessionId,
        action: "download",
        traceId: "trace-mcp-1",
        outPath: "dl.belljartrace",
      });
      expect(overwriteDl.isError).toBe(true);
      expect(overwriteDl.content[0]?.text).toContain("out_path_exists");
      const danglingDl = await callTool(62, "browser_trace", {
        sessionId,
        action: "download",
        traceId: "trace-mcp-1",
        outPath: "dangling-stop.belljartrace",
      });
      expect(danglingDl.isError).toBe(true);
      expect(danglingDl.content[0]?.text).toContain("out_path_outside_root");

      // Unpinned tracePath AND unpinned traceId replays both fail closed.
      const unpinnedReplay = await callTool(7, "browser_trace", {
        action: "replay",
        sessionId,
        tracePath: "saved.belljartrace",
      });
      expect(unpinnedReplay.isError).toBe(true);
      expect(unpinnedReplay.content[0]?.text).toContain("unpinned_trace_key");

      const unpinnedTraceIdReplay = await callTool(71, "browser_trace", {
        action: "replay",
        sessionId,
        traceId: "trace-mcp-1",
      });
      expect(unpinnedTraceIdReplay.isError).toBe(true);
      expect(unpinnedTraceIdReplay.content[0]?.text).toContain("unpinned_trace_key");

      // Traversal in tracePath fails closed.
      const traversalReplay = await callTool(8, "browser_trace", {
        action: "replay",
        sessionId,
        tracePath: "../secret.belljartrace",
        allowUnpinned: true,
      });
      expect(traversalReplay.isError).toBe(true);
      expect(traversalReplay.content[0]?.text).toContain("out_path_outside_root");

      writeFileSync(join(outDir, "pub.pem"), keys.publicKeyPem, { mode: 0o600 });

      // Compiled replay by traceId with pinned publicKeyPath drives session.goto.
      const gotosBefore = fake.getGotoCalls();
      const compiledReplay = await callTool(10, "browser_trace", {
        action: "replay",
        sessionId,
        traceId: "trace-mcp-1",
        publicKeyPath: "pub.pem",
      });
      expect(compiledReplay.isError).toBeUndefined();
      expect(JSON.parse(compiledReplay.content[0]?.text ?? "{}")).toMatchObject({
        ok: true,
        traceId: "trace-mcp-1",
        browserStepCount: 1,
      });
      expect(fake.getGotoCalls()).toBe(gotosBefore + 1);
    } finally {
      await handler.close();
      rmSync(outDir, { recursive: true, force: true });
    }
  });

  test("MCP browser_trace_replay refuses traces containing secret steps before executing any action", async () => {
    const outDir = mkdtempSync(join(tmpdir(), "belljar-mcp-secret-trace-"));
    const login = "https://app.example.test/login";
    const { signed, keys } = await buildSignedBrowserTrace("trace-with-secret", login, (recording) =>
      recording.did({ op: "fill", target: "#pwd", secret: "api_key" }, { url: login }),
    );
    writeFileSync(join(outDir, "secret.belljartrace"), signed.ndjson, { mode: 0o600 });
    writeFileSync(join(outDir, "pub.pem"), keys.publicKeyPem, { mode: 0o600 });

    const fake = fakeTraceSession(signed);
    const handler = createMcpHandler({
      isRemote: true,
      outputDir: outDir,
      createBrowser: () =>
        ({ open: async () => fake.session, close: async () => {} }) as unknown as BelljarBrowser,
    });
    const callTool = async (id: number, name: string, args: Record<string, unknown>) =>
      (
        (await handler.handle({
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: { name, arguments: args },
        })) as { result: { isError?: boolean; content: Array<{ text: string }> } }
      ).result;
    try {
      const opened = await callTool(1, "browser_open", {
        url: "https://app.example.test/login",
        allow: ["https://app.example.test"],
      });
      const { sessionId } = JSON.parse(opened.content[0]?.text ?? "{}") as { sessionId: string };
      const gotosBefore = fake.getGotoCalls();

      const refused = await callTool(2, "browser_trace", {
        action: "replay",
        sessionId,
        tracePath: "secret.belljartrace",
        publicKeyPath: "pub.pem",
      });
      expect(refused.isError).toBe(true);
      expect(refused.content[0]?.text).toContain("secret_replay_forbidden");
      expect(fake.getActCalls()).toBe(0);
      expect(fake.getGotoCalls()).toBe(gotosBefore);
    } finally {
      await handler.close();
      rmSync(outDir, { recursive: true, force: true });
    }
  });

  test("MCP browser_trace(start) fails immediately on rejected remote start without poisoning activeTraces", async () => {
    const outDir = mkdtempSync(join(tmpdir(), "belljar-mcp-start-err-"));
    const { signed } = await buildSignedBrowserTrace("trace-err-1");
    let failNext = true;
    const fake = fakeTraceSession(signed, { startDelayMs: 10 });
    const origStart = fake.session.startTraceRecording.bind(fake.session);
    fake.session.startTraceRecording = ((opts?: { traceId?: string }) => {
      if (failNext) {
        failNext = false;
        return fakeTraceSession(signed, {
          startDelayMs: 10,
          startFail: new Error("trace_already_active"),
        }).session.startTraceRecording(opts);
      }
      return origStart(opts);
    }) as typeof fake.session.startTraceRecording;

    const handler = createMcpHandler({
      isRemote: true,
      outputDir: outDir,
      createBrowser: () =>
        ({ open: async () => fake.session, close: async () => {} }) as unknown as BelljarBrowser,
    });
    const callTool = async (id: number, name: string, args: Record<string, unknown>) =>
      (
        (await handler.handle({
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: { name, arguments: args },
        })) as { result: { isError?: boolean; content: Array<{ text: string }> } }
      ).result;
    try {
      const opened = await callTool(1, "browser_open", {
        url: "https://app.example.test/home",
        allow: ["https://app.example.test"],
      });
      const { sessionId } = JSON.parse(opened.content[0]?.text ?? "{}") as { sessionId: string };
      const first = await callTool(2, "browser_trace", { sessionId, action: "start" });
      expect(first.isError).toBe(true);
      // Retry must succeed because failed start did not poison activeTraces.
      const second = await callTool(3, "browser_trace", { sessionId, action: "start" });
      expect(second.isError).toBeUndefined();
      expect(JSON.parse(second.content[0]?.text ?? "{}").traceId).toBe("trace-err-1");
    } finally {
      await handler.close();
      rmSync(outDir, { recursive: true, force: true });
    }
  });
});
