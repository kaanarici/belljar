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
import { sha256Hex, TRACE_PUBKEY_HEADER, TRACE_SHA256_HEADER } from "@belljar/contracts";
import {
  type BelljarBrowser,
  type BrowserSession,
  generateReceiptSigningKeyPair,
  type PageSnapshot,
  type SessionTraceHandle,
  type SignedTrace,
} from "@belljar/sdk";
import { handmade } from "../../runtime/test/trace-fixture.ts";
import { createMcpHandler } from "../src/mcp.ts";
import { resolveViewTraceSource, runTraceCommand } from "../src/trace-command.ts";
import { writeTimelineHtmlFromText } from "../src/view.ts";

const ITEMS = { items: [{ id: 1, name: "widget" }] };

async function buildSignedHttpTrace(traceId = "trace-phase4a-1", origin = "https://api.example.test") {
  const keys = generateReceiptSigningKeyPair();
  const recording = handmade({ traceId, startUrl: `${origin}/` });
  recording.asked(`${origin}/v1/items`, { responseBody: ITEMS });
  return { signed: await recording.sign(keys.privateKeyPem), keys };
}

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
    close: async () => ({ outcome: "ok" }),
  } as unknown as BrowserSession;
  return { session, getGotoCalls: () => gotoCalls, getActCalls: () => actCalls };
}

describe("Phase 4A CLI & MCP traces (zero-Chrome)", () => {
  test("belljar trace compile refuses unpinned by default and emits TypeScript with --public-key or --allow-unpinned", async () => {
    const dir = mkdtempSync(join(tmpdir(), "belljar-trace-cli-"));
    try {
      const { signed, keys } = await buildSignedHttpTrace();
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

  test("belljar trace replay runs a recording, and refuses one that was changed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "belljar-trace-replay-"));
    const site = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json(ITEMS) });
    try {
      const origin = `http://127.0.0.1:${site.port}`;
      const { signed, keys } = await buildSignedHttpTrace("trace-replay-1", origin);
      const [traceFile, changedFile, keyFile] = ["ok", "changed", "key"].map((name) => join(dir, name));
      writeFileSync(traceFile as string, signed.ndjson);
      writeFileSync(changedFile as string, signed.ndjson.replace("widget", "gadget"));
      writeFileSync(keyFile as string, keys.publicKeyPem);
      const allow = [
        "--public-key",
        keyFile as string,
        "--allow",
        origin,
        "--allow-loopback-egress",
        "--json",
      ];
      const replay = (file = "") => captureConsole(() => runTraceCommand(["replay", file, ...allow]));

      const done = await replay(traceFile);
      expect(done.result).toBe(0);
      expect(JSON.parse(done.stdout)).toMatchObject({
        ...{ ok: true, traceId: "trace-replay-1", keyPinned: true, httpReplayCount: 1, stepsExecuted: 1 },
      });
      const changed = await replay(changedFile);
      expect(changed.result).toBe(1);
      expect(JSON.parse(changed.stdout)).toMatchObject({ ok: false, code: "signature_invalid" });
    } finally {
      site.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });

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
      });
      expect(unpinnedReplay.isError).toBe(true);
      expect(unpinnedReplay.content[0]?.text).toContain("unpinned_trace_key");

      const unpinnedTraceIdReplay = await callTool(71, "browser_trace_replay", {
        sessionId,
        traceId: "trace-mcp-1",
      });
      expect(unpinnedTraceIdReplay.isError).toBe(true);
      expect(unpinnedTraceIdReplay.content[0]?.text).toContain("unpinned_trace_key");

      // Traversal in tracePath fails closed.
      const traversalReplay = await callTool(8, "browser_trace_replay", {
        sessionId,
        tracePath: "../secret.belljartrace",
        allowUnpinned: true,
      });
      expect(traversalReplay.isError).toBe(true);
      expect(traversalReplay.content[0]?.text).toContain("out_path_outside_root");

      writeFileSync(join(outDir, "pub.pem"), keys.publicKeyPem, { mode: 0o600 });

      // Compiled replay by traceId with pinned publicKeyPath drives session.goto.
      const gotosBefore = fake.getGotoCalls();
      const compiledReplay = await callTool(10, "browser_trace_replay", {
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

      const refused = await callTool(2, "browser_trace_replay", {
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

  test("a view of a recording with a long name still fits a file name", async () => {
    const { signed } = await buildSignedHttpTrace("trace-long-label");
    // Long routerHandle:traceId label without outPath must stay under POSIX NAME_MAX (255).
    const longLabel = `${"bjr1.".padEnd(240, "x")}:trace-long-label.belljartrace`;
    const htmlPath = writeTimelineHtmlFromText(signed.ndjson, longLabel);
    try {
      expect(existsSync(htmlPath)).toBe(true);
      expect(readFileSync(htmlPath, "utf8")).toContain("trace-long-label");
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

      const { signed } = await buildSignedHttpTrace("trace-dir-key");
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
    const { signed } = await buildSignedHttpTrace("trace-view-1");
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
            [TRACE_PUBKEY_HEADER]: Buffer.from(signed.publicKeyPem).toString("base64url"),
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
      ).rejects.toThrow(/signature_invalid/);
    } finally {
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
