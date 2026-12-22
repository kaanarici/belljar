// SPDX-License-Identifier: Apache-2.0
// Zero-Chrome unit tests for Phase 4A CLI `trace`, remote `view`, and MCP `browser_trace*` tools.
import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Hex } from "@belljar/contracts";
import { encodeTracePubKeyHeader, TRACE_PUBKEY_HEADER, TRACE_SHA256_HEADER } from "@belljar/contracts/traces";
import {
  type BelljarBrowser,
  type BrowserSession,
  generateReceiptSigningKeyPair,
  type PageSnapshot,
  type SessionTraceHandle,
  TraceRecorder,
} from "@belljar/sdk";
import { createMcpHandler } from "../src/mcp.ts";
import { resolveViewTraceSource, runTraceCommand } from "../src/trace-command.ts";

function buildSignedHttpTrace(traceId = "trace-phase4a-1") {
  const keys = generateReceiptSigningKeyPair();
  const recorder = new TraceRecorder({
    traceId,
    principalId: "principal-test",
    startUrl: "https://api.example.test/",
  });
  recorder.recordHttp({
    method: "GET",
    url: "https://api.example.test/v1/items",
    status: 200,
    contentType: "application/json",
    responseBody: { items: [{ id: 1, name: "widget" }] },
  });
  const signed = recorder.finalize(keys.privateKeyPem);
  return { signed, keys };
}

function buildSignedBrowserTrace(traceId = "trace-browser-1", url = "https://app.example.test/home") {
  const keys = generateReceiptSigningKeyPair();
  const recorder = new TraceRecorder({
    traceId,
    principalId: "principal-test",
    startUrl: url,
  });
  recorder.recordNavigate({ url, finalUrl: url, status: 200 });
  const signed = recorder.finalize(keys.privateKeyPem);
  return { signed, keys };
}

async function captureConsole<T>(fn: () => Promise<T>) {
  const out: string[] = [];
  const err: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  const origWrite = process.stdout.write.bind(process.stdout);
  console.log = (...args: unknown[]) => out.push(args.map(String).join(" "));
  console.error = (...args: unknown[]) => err.push(args.map(String).join(" "));
  process.stdout.write = ((chunk: string | Uint8Array) => {
    out.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
    return true;
  }) as typeof process.stdout.write;
  try {
    const result = await fn();
    return { result, stdout: out.join("\n"), stderr: err.join("\n") };
  } finally {
    console.log = origLog;
    console.error = origErr;
    process.stdout.write = origWrite;
  }
}

function fakeTraceSession(signed: ReturnType<typeof buildSignedBrowserTrace>["signed"]) {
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
    act: async () => ({
      ok: true,
      effect: "confirmed",
      url: snap.url,
      evidence: {},
    }),
    apiExchanges: () => [],
    exportApiSpec: async () => ({ endpoints: [] }),
    startTraceRecording: (opts?: { traceId?: string }): SessionTraceHandle => {
      active = true;
      return {
        traceId: opts?.traceId ?? signed.traceId,
        startedAtMs: 1_700_000_000_000,
        droppedExchanges: 0,
        get recorder(): never {
          throw new Error("remote");
        },
        stop: async () => {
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
              recordCredentialedGets: false,
            },
          }
        : {}),
      traces: [
        {
          traceId: signed.traceId,
          sha256: signed.sha256,
          bytes: Buffer.byteLength(signed.ndjson, "utf8"),
          entryCount: signed.entryCount,
          publicKeyPem: signed.publicKeyPem,
          droppedExchanges: 0,
          startedAtMs: 1_700_000_000_000,
          stoppedAtMs: 1_700_000_001_000,
          archived: false,
        },
      ],
    }),
    downloadTrace: async (traceId: string, destPath?: string) => {
      if (traceId !== signed.traceId) throw new Error("trace_not_found");
      const bytes = Buffer.from(signed.ndjson, "utf8");
      if (destPath) writeFileSync(destPath, bytes, { mode: 0o600 });
      return {
        traceId: signed.traceId,
        ndjson: signed.ndjson,
        sha256: signed.sha256,
        publicKeyPem: signed.publicKeyPem,
        bytes: bytes.byteLength,
        ...(destPath ? { path: destPath } : {}),
      };
    },
    close: async () => ({ outcome: "ok" }),
  } as unknown as BrowserSession;
  return { session, getGotoCalls: () => gotoCalls };
}

describe("Phase 4A CLI & MCP traces (zero-Chrome)", () => {
  test("belljar trace compile refuses unpinned by default and emits TypeScript with --public-key or --allow-unpinned", async () => {
    const dir = mkdtempSync(join(tmpdir(), "belljar-trace-cli-"));
    try {
      const { signed, keys } = buildSignedHttpTrace();
      const traceFile = join(dir, "sample.belljartrace");
      const keyFile = join(dir, "signer.pub.pem");
      const outTs = join(dir, "workflow.ts");
      writeFileSync(traceFile, signed.ndjson, "utf8");
      writeFileSync(keyFile, keys.publicKeyPem, "utf8");

      const unpinned = await captureConsole(() => runTraceCommand(["compile", traceFile, "--json"]));
      expect(unpinned.result).toBe(1);
      expect(JSON.parse(unpinned.stdout)).toMatchObject({ ok: false, code: "unpinned_trace_key" });

      const both = await captureConsole(() =>
        runTraceCommand(["compile", traceFile, "--public-key", keyFile, "--allow-unpinned", "--json"]),
      );
      expect(both.result).toBe(1);
      expect(JSON.parse(both.stdout)).toMatchObject({ ok: false, code: "unpinned_trace_key" });

      const pinned = await captureConsole(() =>
        runTraceCommand([
          "compile",
          traceFile,
          "--public-key",
          keyFile,
          "--out",
          outTs,
          "--fn",
          "fetchItems",
          "--json",
        ]),
      );
      expect(pinned.result).toBe(0);
      expect(JSON.parse(pinned.stdout)).toMatchObject({
        ok: true,
        traceId: signed.traceId,
        keyPinned: true,
        outPath: outTs,
      });
      const code = readFileSync(outTs, "utf8");
      expect(code).toContain("export function fetchItems(");
      expect(code).toContain(signed.traceId);

      const allowed = await captureConsole(() =>
        runTraceCommand(["compile", traceFile, "--allow-unpinned", "--json"]),
      );
      expect(allowed.result).toBe(0);
      expect(JSON.parse(allowed.stdout)).toMatchObject({ ok: true, keyPinned: false });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("belljar trace replay --hermetic replays offline and rejects tampered NDJSON", async () => {
    const dir = mkdtempSync(join(tmpdir(), "belljar-trace-hermetic-"));
    try {
      const { signed, keys } = buildSignedHttpTrace("trace-hermetic-1");
      const traceFile = join(dir, "ok.belljartrace");
      const tamperedFile = join(dir, "tampered.belljartrace");
      const keyFile = join(dir, "signer.pub.pem");
      writeFileSync(traceFile, signed.ndjson, "utf8");
      writeFileSync(tamperedFile, signed.ndjson.replace("widget", "gadget"), "utf8");
      writeFileSync(keyFile, keys.publicKeyPem, "utf8");

      const okRun = await captureConsole(() =>
        runTraceCommand(["replay", traceFile, "--public-key", keyFile, "--hermetic", "--json"]),
      );
      expect(okRun.result).toBe(0);
      expect(JSON.parse(okRun.stdout)).toMatchObject({
        ok: true,
        mode: "hermetic",
        traceId: "trace-hermetic-1",
        httpReplayCount: 1,
        stepsExecuted: 1,
      });

      const badRun = await captureConsole(() =>
        runTraceCommand(["replay", tamperedFile, "--public-key", keyFile, "--hermetic", "--json"]),
      );
      expect(badRun.result).toBe(1);
      expect(JSON.parse(badRun.stdout)).toMatchObject({ ok: false, code: "hash_mismatch" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("MCP browser_trace and browser_trace_replay enforce outRoot confinement, 0600 mode, and pinning", async () => {
    const outDir = mkdtempSync(join(tmpdir(), "belljar-mcp-trace-"));
    const { signed, keys } = buildSignedBrowserTrace("trace-mcp-1");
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
      expect(JSON.parse(started.content[0]?.text ?? "{}")).toMatchObject({ ok: true, active: true });

      const escaped = await callTool(3, "browser_trace", {
        sessionId,
        action: "stop",
        out: "../escape.belljartrace",
      });
      expect(escaped.isError).toBe(true);
      expect(escaped.content[0]?.text).toContain("out_path_outside_root");

      const stopped = await callTool(4, "browser_trace", {
        sessionId,
        action: "stop",
        out: "saved.belljartrace",
      });
      expect(stopped.isError).toBeUndefined();
      const stopMeta = JSON.parse(stopped.content[0]?.text ?? "{}") as {
        ok: boolean;
        traceId: string;
        path: string;
      };
      expect(stopMeta.ok).toBe(true);
      expect(stopMeta.traceId).toBe("trace-mcp-1");
      expect(statSync(stopMeta.path).mode & 0o777).toBe(0o600);

      const listed = await callTool(5, "browser_trace", { sessionId, action: "list" });
      expect(listed.isError).toBeUndefined();
      expect(JSON.parse(listed.content[0]?.text ?? "{}")).toMatchObject({ ok: true });

      const downloaded = await callTool(6, "browser_trace", {
        sessionId,
        action: "download",
        traceId: "trace-mcp-1",
        out: "dl.belljartrace",
      });
      expect(downloaded.isError).toBeUndefined();
      expect(statSync(join(outDir, "dl.belljartrace")).mode & 0o777).toBe(0o600);

      // Unpinned tracePath replay fails closed.
      const unpinnedReplay = await callTool(7, "browser_trace_replay", {
        sessionId,
        tracePath: "saved.belljartrace",
        mode: "hermetic",
      });
      expect(unpinnedReplay.isError).toBe(true);
      expect(unpinnedReplay.content[0]?.text).toContain("unpinned_trace_key");

      // Traversal in tracePath fails closed.
      const traversalReplay = await callTool(8, "browser_trace_replay", {
        sessionId,
        tracePath: "../secret.belljartrace",
        allowUnpinned: true,
        mode: "hermetic",
      });
      expect(traversalReplay.isError).toBe(true);
      expect(traversalReplay.content[0]?.text).toContain("out_path_outside_root");

      // Pinned hermetic replay succeeds.
      writeFileSync(join(outDir, "pub.pem"), keys.publicKeyPem, { mode: 0o600 });
      const hermeticReplay = await callTool(9, "browser_trace_replay", {
        sessionId,
        tracePath: "saved.belljartrace",
        publicKeyPath: "pub.pem",
        mode: "hermetic",
      });
      expect(hermeticReplay.isError).toBeUndefined();
      expect(JSON.parse(hermeticReplay.content[0]?.text ?? "{}")).toMatchObject({
        ok: true,
        mode: "hermetic",
        traceId: "trace-mcp-1",
      });

      // Compiled replay by traceId drives session.goto without secret authorization.
      const gotosBefore = fake.getGotoCalls();
      const compiledReplay = await callTool(10, "browser_trace_replay", {
        sessionId,
        traceId: "trace-mcp-1",
        mode: "compiled",
      });
      expect(compiledReplay.isError).toBeUndefined();
      expect(JSON.parse(compiledReplay.content[0]?.text ?? "{}")).toMatchObject({
        ok: true,
        mode: "compiled",
        traceId: "trace-mcp-1",
        browserStepCount: 1,
      });
      expect(fake.getGotoCalls()).toBe(gotosBefore + 1);
    } finally {
      await handler.close();
      rmSync(outDir, { recursive: true, force: true });
    }
  });

  test("resolveViewTraceSource fetches and verifies a remote trace from a loopback stub", async () => {
    const { signed } = buildSignedHttpTrace("trace-view-1");
    let tamper = false;
    const dir = mkdtempSync(join(tmpdir(), "belljar-view-remote-"));
    const keyFile = join(dir, "api.key");
    writeFileSync(keyFile, "test-api-key-123\n", { mode: 0o600 });
    chmodSync(keyFile, 0o600);

    const server = http.createServer((req, res) => {
      if (req.headers.authorization !== "Bearer test-api-key-123") {
        res
          .writeHead(401, { "content-type": "application/json" })
          .end(JSON.stringify({ error: { code: "unauthorized" } }));
        return;
      }
      if (req.url === "/v1/leases/lh-1/traces") {
        const fileSha = sha256Hex(Buffer.from(signed.ndjson, "utf8"));
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            traces: [
              {
                traceId: signed.traceId,
                sha256: fileSha,
                bytes: Buffer.byteLength(signed.ndjson, "utf8"),
                entryCount: signed.entryCount,
                publicKeyPem: signed.publicKeyPem,
                droppedExchanges: 0,
                startedAtMs: 100,
                stoppedAtMs: 200,
                archived: true,
              },
            ],
            archived: true,
          }),
        );
        return;
      }
      if (req.url === `/v1/leases/lh-1/traces/${signed.traceId}`) {
        const fileSha = sha256Hex(Buffer.from(signed.ndjson, "utf8"));
        const body = tamper ? signed.ndjson.replace("widget", "tampered") : signed.ndjson;
        res
          .writeHead(200, {
            "content-type": "application/x-ndjson; charset=utf-8",
            [TRACE_SHA256_HEADER]: fileSha,
            [TRACE_PUBKEY_HEADER]: encodeTracePubKeyHeader(signed.publicKeyPem),
          })
          .end(body);
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as { port: number };
    const endpoint = `http://127.0.0.1:${addr.port}`;
    try {
      const latest = await resolveViewTraceSource("lh-1", { endpoint, apiKeyFile: keyFile });
      expect(latest.label).toBe(`lh-1:${signed.traceId}.belljartrace`);
      expect(latest.ndjson).toBe(signed.ndjson);

      const explicit = await resolveViewTraceSource(`lh-1:${signed.traceId}`, {
        endpoint,
        apiKeyFile: keyFile,
      });
      expect(explicit.ndjson).toBe(signed.ndjson);

      tamper = true;
      await expect(
        resolveViewTraceSource(`lh-1:${signed.traceId}`, { endpoint, apiKeyFile: keyFile }),
      ).rejects.toThrow(/sha256 mismatch/i);
    } finally {
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
