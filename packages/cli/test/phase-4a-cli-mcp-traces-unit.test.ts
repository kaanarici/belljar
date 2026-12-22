// SPDX-License-Identifier: Apache-2.0
// Zero-Chrome unit tests for Phase 4A CLI `trace`, remote `view`, and MCP `browser_trace*` tools.
import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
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
import { replayTraceHermetic, resolveViewTraceSource, runTraceCommand } from "../src/trace-command.ts";
import { writeTimelineHtmlFromText } from "../src/view.ts";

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

function fakeTraceSession(
  signed: ReturnType<typeof buildSignedBrowserTrace>["signed"],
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
        droppedExchanges: 0,
        recorder: undefined,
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
        bodySha256: signed.sha256,
        publicKeyPem: signed.publicKeyPem,
        keyPinned: dlOpts?.publicKeyPem !== undefined,
        bytes: bytes.byteLength,
        ...(destPath ? { path: destPath } : {}),
      };
    },
    close: async () => ({ outcome: "ok" }),
  } as unknown as BrowserSession;
  return { session, getGotoCalls: () => gotoCalls, getActCalls: () => actCalls };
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
      expect(JSON.parse(started.content[0]?.text ?? "{}")).toMatchObject({
        ok: true,
        active: true,
        traceId: "trace-mcp-1",
      });

      const escaped = await callTool(3, "browser_trace", {
        sessionId,
        action: "stop",
        out: "../escape.belljartrace",
      });
      expect(escaped.isError).toBe(true);
      expect(escaped.content[0]?.text).toContain("out_path_outside_root");

      // Dangling symlink at stop out path is refused WITHOUT losing the active trace.
      symlinkSync("/tmp/nonexistent-belljar-target", join(outDir, "dangling-stop.belljartrace"));
      const danglingStop = await callTool(31, "browser_trace", {
        sessionId,
        action: "stop",
        out: "dangling-stop.belljartrace",
      });
      expect(danglingStop.isError).toBe(true);
      expect(danglingStop.content[0]?.text).toContain("out_path_outside_root");

      const stopped = await callTool(4, "browser_trace", {
        sessionId,
        action: "stop",
        out: "saved.belljartrace",
      });
      expect(stopped.isError).toBeUndefined();
      const stopMeta = JSON.parse(stopped.content[0]?.text ?? "{}") as {
        ok: boolean;
        traceId: string;
        sha256: string;
        bodySha256: string;
        path: string;
      };
      expect(stopMeta.ok).toBe(true);
      expect(stopMeta.traceId).toBe("trace-mcp-1");
      expect(stopMeta.sha256).toBe(sha256Hex(Buffer.from(signed.ndjson, "utf8")));
      expect(stopMeta.bodySha256).toBe(signed.sha256);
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
      expect(JSON.parse(downloaded.content[0]?.text ?? "{}").sha256).toBe(stopMeta.sha256);
      expect(statSync(join(outDir, "dl.belljartrace")).mode & 0o777).toBe(0o600);

      // Existing file & dangling symlink on download both fail closed (never overwrite).
      const overwriteDl = await callTool(61, "browser_trace", {
        sessionId,
        action: "download",
        traceId: "trace-mcp-1",
        out: "dl.belljartrace",
      });
      expect(overwriteDl.isError).toBe(true);
      expect(overwriteDl.content[0]?.text).toContain("out_path_exists");
      const danglingDl = await callTool(62, "browser_trace", {
        sessionId,
        action: "download",
        traceId: "trace-mcp-1",
        out: "dangling-stop.belljartrace",
      });
      expect(danglingDl.isError).toBe(true);
      expect(danglingDl.content[0]?.text).toContain("out_path_outside_root");

      // Unpinned tracePath AND unpinned traceId replays both fail closed.
      const unpinnedReplay = await callTool(7, "browser_trace_replay", {
        sessionId,
        tracePath: "saved.belljartrace",
        mode: "hermetic",
      });
      expect(unpinnedReplay.isError).toBe(true);
      expect(unpinnedReplay.content[0]?.text).toContain("unpinned_trace_key");

      const unpinnedTraceIdReplay = await callTool(71, "browser_trace_replay", {
        sessionId,
        traceId: "trace-mcp-1",
        mode: "compiled",
      });
      expect(unpinnedTraceIdReplay.isError).toBe(true);
      expect(unpinnedTraceIdReplay.content[0]?.text).toContain("unpinned_trace_key");

      // Traversal in tracePath fails closed.
      const traversalReplay = await callTool(8, "browser_trace_replay", {
        sessionId,
        tracePath: "../secret.belljartrace",
        allowUnpinned: true,
        mode: "hermetic",
      });
      expect(traversalReplay.isError).toBe(true);
      expect(traversalReplay.content[0]?.text).toContain("out_path_outside_root");

      // Pinned hermetic replay succeeds; params in hermetic mode are rejected.
      writeFileSync(join(outDir, "pub.pem"), keys.publicKeyPem, { mode: 0o600 });
      const hermeticParamsErr = await callTool(81, "browser_trace_replay", {
        sessionId,
        tracePath: "saved.belljartrace",
        publicKeyPath: "pub.pem",
        mode: "hermetic",
        params: { q: "x" },
      });
      expect(hermeticParamsErr.isError).toBe(true);
      expect(hermeticParamsErr.content[0]?.text).toContain("invalid_argument");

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

      // Compiled replay by traceId with pinned publicKeyPath drives session.goto.
      const gotosBefore = fake.getGotoCalls();
      const compiledReplay = await callTool(10, "browser_trace_replay", {
        sessionId,
        traceId: "trace-mcp-1",
        publicKeyPath: "pub.pem",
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

  test("MCP browser_trace_replay refuses traces containing secret steps before executing any action", async () => {
    const outDir = mkdtempSync(join(tmpdir(), "belljar-mcp-secret-trace-"));
    const keys = generateReceiptSigningKeyPair();
    const rec = new TraceRecorder({
      traceId: "trace-with-secret",
      principalId: "p1",
      startUrl: "https://app.example.test/login",
    });
    rec.recordNavigate({
      url: "https://app.example.test/login",
      finalUrl: "https://app.example.test/login",
      status: 200,
    });
    rec.recordAction(
      { op: "fill", target: "#pwd", secret: "api_key" },
      { effect: "confirmed", url: "https://app.example.test/login", evidence: {} },
    );
    const signed = rec.finalize(keys.privateKeyPem);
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

      const refused = await callTool(2, "browser_trace_replay", {
        sessionId,
        tracePath: "secret.belljartrace",
        publicKeyPath: "pub.pem",
        mode: "compiled",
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
    const { signed } = buildSignedBrowserTrace("trace-err-1");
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

  test("replayTraceHermetic handles snapshotId, refused actions, and redacted secret fills, and view bounds long labels", () => {
    const keys = generateReceiptSigningKeyPair();
    const rec = new TraceRecorder({
      traceId: "trace-complex-hermetic",
      principalId: "p1",
      startUrl: "https://app.example.test/",
    });
    rec.recordSnapshot({
      url: "https://app.example.test/",
      snapshotId: 7,
      tree: 'textbox "Token" @e1\nbutton "Submit" @e2',
      estimatedTokens: 20,
      nodes: {
        "@e1": { ref: "@e1", role: "textbox", name: "Token" } as never,
        "@e2": { ref: "@e2", role: "button", name: "Submit" } as never,
      },
    });
    // Refused action (dropped by compileTrace)
    rec.recordAction(
      { op: "click", target: "@e2", snapshotId: 7 },
      { effect: "refused", url: "https://app.example.test/", evidence: { reason: "target_disabled" } },
    );
    // Redacted secret fill with snapshotId (rewritten to `secret: "API_TOK"`, snapshotId stripped)
    rec.recordAction(
      { op: "fill", target: "@e1", value: "[REDACTED:API_TOK]", snapshotId: 7 },
      { effect: "confirmed", url: "https://app.example.test/", evidence: {} },
    );
    // Confirmed click with snapshotId
    rec.recordAction(
      { op: "click", target: "@e2", snapshotId: 7 },
      { effect: "confirmed", url: "https://app.example.test/done", evidence: {} },
    );
    const signed = rec.finalize(keys.privateKeyPem);
    const { compileTrace, parseAndVerifyTrace } = require("@belljar/sdk") as typeof import("@belljar/sdk");
    const verified = parseAndVerifyTrace(signed.ndjson, keys.publicKeyPem);
    const compiled = compileTrace(verified);
    const res = replayTraceHermetic(verified, compiled.steps);
    expect(res.ok).toBe(true);
    expect(res.stepsExecuted).toBe(2);
    expect(() => replayTraceHermetic(verified, compiled.steps, { a: "b" })).toThrow(/hermetic/i);

    // Long routerHandle:traceId label without outPath must stay under POSIX NAME_MAX (255).
    const longLabel = `${"bjr1.".padEnd(240, "x")}:trace-complex-hermetic.belljartrace`;
    const htmlPath = writeTimelineHtmlFromText(signed.ndjson, longLabel);
    try {
      expect(existsSync(htmlPath)).toBe(true);
      expect(readFileSync(htmlPath, "utf8")).toContain("trace-complex-hermetic");
    } finally {
      rmSync(join(htmlPath, ".."), { recursive: true, force: true });
    }
  });

  test("resolveViewTraceSource rejects missing local paths without hitting BELLJAR_ENDPOINT and rejects directory --public-key", async () => {
    const dir = mkdtempSync(join(tmpdir(), "belljar-view-bounds-"));
    try {
      await expect(
        resolveViewTraceSource("./does-not-exist.belljartrace", {
          env: { BELLJAR_ENDPOINT: "http://127.0.0.1:1", BELLJAR_API_KEY: "secret" },
        }),
      ).rejects.toThrow(/File not found/);
      await expect(
        resolveViewTraceSource(":only-trace-id", {
          endpoint: "http://127.0.0.1:1",
          env: { BELLJAR_API_KEY: "secret" },
        }),
      ).rejects.toThrow(/Invalid remote trace target/);

      const { signed } = buildSignedHttpTrace("trace-dir-key");
      const traceFile = join(dir, "t.belljartrace");
      writeFileSync(traceFile, signed.ndjson, "utf8");
      const badKey = await captureConsole(() =>
        runTraceCommand(["compile", traceFile, "--public-key", dir, "--json"]),
      );
      expect(badKey.result).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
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
                droppedEntries: 0,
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
