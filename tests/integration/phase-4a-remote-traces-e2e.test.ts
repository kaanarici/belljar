// SPDX-License-Identifier: Apache-2.0
// Phase 4A real-Chrome E2E: remote `.belljartrace` recording over Daemon + FleetRouter + LocalArtifactStore,
// post-close archival + teardown auto-finalization, cross-tenant 404 isolation, zero-plaintext secret redaction,
// CLI `trace compile`/`replay`/`view`, and MCP `browser_trace` + `browser_trace_replay`.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import type net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createMcpHandler,
  resolveViewTraceSource,
  runTraceCommand,
  writeTimelineHtmlFromText,
} from "@belljar/cli";
import { createArtifactStore } from "@belljar/contracts";
import { startDaemon } from "@belljar/daemon";
import { createFleetRouterServer } from "@belljar/fleet";
import {
  compileTrace,
  createBrowser,
  createHermeticReplayer,
  parseAndVerifyTrace,
  type RemoteLeaseProvider,
  runCompiledWorkflow,
} from "@belljar/sdk";

interface AppFixture {
  readonly server: http.Server;
  readonly origin: string;
  readonly submissions: Array<{ note: string; secret: string }>;
  apiHits: number;
}

async function startAppFixture(): Promise<AppFixture> {
  const submissions: AppFixture["submissions"] = [];
  const state: { apiHits: number } = { apiHits: 0 };
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/api/catalog") {
        state.apiHits += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ items: [{ sku: "BJ-4A", price: 42 }], version: 1 }));
        return;
      }
      if (url.pathname === "/submit" && req.method === "POST") {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as {
          note?: string;
          secret?: string;
        };
        submissions.push({ note: String(parsed.note ?? ""), secret: String(parsed.secret ?? "") });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ saved: true, count: submissions.length }));
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
<html><head><title>Trace Lab</title></head><body>
  <h1>Trace Lab</h1>
  <form id="f">
    <input id="note" type="text" aria-label="Order Note" />
    <input id="pin" type="password" aria-label="Account PIN" />
    <button id="loadBtn" type="button">Load Catalog</button>
    <button id="saveBtn" type="button">Save Order</button>
  </form>
  <pre id="out">idle</pre>
  <script>
    document.getElementById("loadBtn").addEventListener("click", async () => {
      const data = await (await fetch("/api/catalog")).json();
      document.getElementById("out").textContent = "catalog:" + data.items[0].sku;
    });
    document.getElementById("saveBtn").addEventListener("click", async () => {
      const note = document.getElementById("note").value;
      const secret = document.getElementById("pin").value;
      const r = await fetch("/submit", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ note, secret }),
      });
      document.getElementById("out").textContent = r.ok ? "saved:" + note : "error";
    });
  </script>
</body></html>`);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
  return {
    server,
    origin,
    submissions,
    get apiHits() {
      return state.apiHits;
    },
    set apiHits(v: number) {
      state.apiHits = v;
    },
  };
}

describe("Phase 4A real-Chrome E2E: remote .belljartrace, FleetRouter archival, CLI compile/replay/view & MCP", () => {
  let app: AppFixture;
  let workDir = "";
  let artifactDir = "";
  let daemon: ReturnType<typeof startDaemon>;
  let router: ReturnType<typeof createFleetRouterServer>;
  const apiKeyA = "belljar_sk_p4a_tenant_a_0123456789abcdef";
  const apiKeyB = "belljar_sk_p4a_tenant_b_0123456789abcdef";
  const adminToken = "belljar_adm_p4a_e2e_0123456789abcdef";
  const serviceToken = "belljar_svc_p4a_e2e_0123456789abcdef";
  const capKey = "belljar_cap_p4a_e2e_0123456789abcdef";
  const keyring = { activeKid: "k1", keys: { k1: "phase4a-e2e-signing-key-32bytes-minimum!" } };
  let apiKeyFileA = "";

  beforeAll(async () => {
    workDir = mkdtempSync(join(tmpdir(), "belljar-p4a-e2e-"));
    artifactDir = join(workDir, "artifacts");
    apiKeyFileA = join(workDir, "tenant-a.key");
    writeFileSync(apiKeyFileA, `${apiKeyA}\n`, { mode: 0o600 });
    const sharedStore = createArtifactStore({ kind: "local", rootDir: artifactDir });

    app = await startAppFixture();
    daemon = startDaemon({
      nodeId: "p4a-node-1",
      bootId: "boot-p4a-1",
      hostname: "127.0.0.1",
      port: 0,
      artifactStore: sharedStore,
      apiKeys: [
        {
          keyId: "k-a",
          principalId: "tenant-a",
          key: apiKeyA,
          capabilityCeiling: "full",
          maxTtlMs: 120_000,
          allowAnyLoopback: true,
        },
        {
          keyId: "k-b",
          principalId: "tenant-b",
          key: apiKeyB,
          capabilityCeiling: "full",
          maxTtlMs: 120_000,
          allowAnyLoopback: true,
        },
      ],
      routerServiceTokens: [
        { tokenId: "router", token: serviceToken, capabilityCeiling: "full", allowAnyLoopback: true },
      ],
      capacityReaderKeys: [capKey],
      adminTokens: [adminToken],
      localProviderOptions: { warmPoolSize: 0, maxConcurrent: 4 },
    });

    router = createFleetRouterServer({
      hostname: "127.0.0.1",
      port: 0,
      intentsDbPath: ":memory:",
      artifactStore: sharedStore,
      keyring,
      nodeServiceToken: serviceToken,
      nodes: [{ nodeId: "p4a-node-1", origin: daemon.origin, capacityKey: capKey }],
      authTokens: [
        { keyId: "k-a", tenantId: "tenant-a", key: apiKeyA },
        { keyId: "k-b", tenantId: "tenant-b", key: apiKeyB },
      ],
      adminTokens: [adminToken],
      pollIntervalMs: 50,
    });
    await router.router.pool.pollAllNow();
  }, 30_000);

  afterAll(async () => {
    await router?.close().catch(() => {});
    await daemon?.close().catch(() => {});
    await new Promise((r) => app?.server.close(r));
    rmSync(workDir, { recursive: true, force: true });
  }, 30_000);

  test("remote SDK over FleetRouter: record, secret redaction, post-close archival, compile, replay, CLI & view", async () => {
    const browserA = createBrowser({ endpoint: router.origin, apiKey: apiKeyA });
    const browserB = createBrowser({ endpoint: router.origin, apiKey: apiKeyB });
    const secretPin = "PIN-994411-NEVER-IN-TRACE";
    try {
      const session = await browserA.open({
        allow: [app.origin],
        egressPolicy: { allowLoopbackOrigins: [app.origin] },
      });
      expect(session.capabilities().features.traceRecording).toEqual({ supported: true });
      await session.registerSecret("acct_pin", secretPin, { allowedOrigins: [app.origin] });

      // Start trace synchronously BEFORE goto; SDK orders POST /traces/start ahead of goto.
      const rec = session.startTraceRecording({ traceId: "order-flow-1" });
      await session.goto(`${app.origin}/`);
      await session.snapshot();
      await session.act({ op: "click", target: "#loadBtn" }, { throwOnRefusal: true });
      await session.act({ op: "fill", target: "#note", value: "first-order" }, { throwOnRefusal: true });
      await session.fillSecret("#pin", "acct_pin", { throwOnRefusal: true });
      await session.act({ op: "click", target: "#saveBtn" }, { throwOnRefusal: true });

      const signed = await rec.stop();
      expect(signed.traceId).toBe("order-flow-1");
      expect(signed.ndjson).not.toContain(secretPin);
      expect(signed.ndjson).toContain("/api/catalog");

      const liveList = await session.listTraces();
      expect(liveList.traces.map((t) => t.traceId)).toEqual(["order-flow-1"]);
      expect(liveList.traces[0]?.archived).toBe(true);

      const leaseId = session.lease.leaseId;
      const routerHandle = (browserA.provider as RemoteLeaseProvider).getHandleForLease(leaseId) ?? leaseId;
      await session.close("completed");

      // Post-close download through FleetRouter -> LocalArtifactStore archive.
      const archivedList = await browserA.listLeaseTraces(leaseId);
      expect(archivedList.archived).toBe(true);
      expect(archivedList.traces.map((t) => t.traceId)).toEqual(["order-flow-1"]);

      const savedPath = join(workDir, "order-flow-1.belljartrace");
      const pubKeyPath = join(workDir, "order-flow-1.pub.pem");
      const downloaded = await browserA.downloadLeaseTrace(leaseId, "order-flow-1", savedPath);
      expect(downloaded.ndjson).toBe(signed.ndjson);
      expect(downloaded.publicKeyPem).toBe(signed.publicKeyPem);
      if (process.platform !== "win32") expect(statSync(savedPath).mode & 0o777).toBe(0o600);
      writeFileSync(pubKeyPath, downloaded.publicKeyPem, { mode: 0o600 });

      // Cross-tenant isolation: Tenant B cannot list or download Tenant A's archived trace.
      await expect(browserB.listLeaseTraces(routerHandle)).rejects.toThrow();
      await expect(browserB.downloadLeaseTrace(routerHandle, "order-flow-1")).rejects.toThrow();

      // Compile & hermetic replay (zero network hits!).
      const verified = parseAndVerifyTrace(downloaded.ndjson, downloaded.publicKeyPem);
      const compiled = compileTrace(verified);
      const hitsBeforeHermetic = app.apiHits;
      const hermetic = createHermeticReplayer(verified);
      const httpSteps = compiled.steps.filter((s) => s.kind === "http_replay");
      expect(httpSteps.length).toBeGreaterThanOrEqual(1);
      for (const step of httpSteps) {
        const res = hermetic.fetchRecorded(step.method, step.url);
        expect(res.status).toBe(200);
      }
      expect(app.apiHits).toBe(hitsBeforeHermetic);

      // Live compiled replay on a fresh remote session (for non-secret steps, without secret auth).
      const replayTraceRec = await browserA.open({
        allow: [app.origin],
        egressPolicy: { allowLoopbackOrigins: [app.origin] },
      });
      try {
        const cleanRec = replayTraceRec.startTraceRecording({ traceId: "public-read-1" });
        await replayTraceRec.goto(`${app.origin}/`);
        await replayTraceRec.snapshot();
        await replayTraceRec.act({ op: "click", target: "#loadBtn" }, { throwOnRefusal: true });
        const cleanSigned = await cleanRec.stop();
        const cleanCompiled = compileTrace(parseAndVerifyTrace(cleanSigned.ndjson, cleanSigned.publicKeyPem));
        const replayed = await runCompiledWorkflow(cleanCompiled, {
          session: replayTraceRec,
          egressPolicy: { allowLoopbackOrigins: [app.origin] },
        });
        expect(replayed.ok).toBe(true);
        expect(replayed.stepsExecuted).toBeGreaterThan(0);
      } finally {
        await replayTraceRec.close("completed");
      }

      // CLI `trace compile` refuses unpinned by default, succeeds with `--public-key`, and `replay --hermetic` passes.
      const compiledTsOut = join(workDir, "compiled-workflow.ts");
      expect(await runTraceCommand(["compile", savedPath, "--out", compiledTsOut, "--json"])).toBe(1);
      expect(
        await runTraceCommand([
          "compile",
          savedPath,
          "--public-key",
          pubKeyPath,
          "--out",
          compiledTsOut,
          "--json",
        ]),
      ).toBe(0);
      expect(readFileSync(compiledTsOut, "utf8")).toContain("export function runCompiledTrace");
      expect(
        await runTraceCommand(["replay", savedPath, "--public-key", pubKeyPath, "--hermetic", "--json"]),
      ).toBe(0);

      // Remote `belljar view` source resolver fetches & verifies archived trace, then writes clean HTML.
      const viewSource = await resolveViewTraceSource(`${routerHandle}:order-flow-1`, {
        endpoint: router.origin,
        apiKeyFile: apiKeyFileA,
      });
      expect(viewSource.ndjson).toBe(signed.ndjson);
      const htmlPath = writeTimelineHtmlFromText(
        viewSource.ndjson,
        viewSource.label,
        join(workDir, "view.html"),
      );
      const html = readFileSync(htmlPath, "utf8");
      expect(html).toContain("order-flow-1");
      expect(html).not.toContain(secretPin);
    } finally {
      await browserA.close();
      await browserB.close();
    }
  }, 60_000);

  test("teardown auto-finalizes an active remote trace and archives it for post-close fetch", async () => {
    const browserA = createBrowser({ endpoint: router.origin, apiKey: apiKeyA });
    try {
      const session = await browserA.open({
        allow: [app.origin],
        egressPolicy: { allowLoopbackOrigins: [app.origin] },
      });
      const leaseHandle = session.lease.leaseId;
      // Start trace and close WITHOUT calling stop(); daemon reaper must finalize + archive!
      session.startTraceRecording({ traceId: "auto-archive-1" });
      await session.goto(`${app.origin}/`);
      await session.snapshot();
      await session.close("completed");

      const archivedList = await browserA.listLeaseTraces(leaseHandle);
      expect(archivedList.traces.map((t) => t.traceId)).toContain("auto-archive-1");
      const dl = await browserA.downloadLeaseTrace(leaseHandle, "auto-archive-1");
      const verified = parseAndVerifyTrace(dl.ndjson, dl.publicKeyPem);
      expect(verified.header.traceId).toBe("auto-archive-1");
    } finally {
      await browserA.close();
    }
  }, 60_000);

  test("MCP browser_trace + browser_trace_replay on real Chrome over FleetRouter", async () => {
    const mcpOutDir = join(workDir, "mcp-traces");
    const handler = createMcpHandler({
      isRemote: true,
      allowLoopbackEgress: true,
      outputDir: mcpOutDir,
      createBrowser: () => createBrowser({ endpoint: router.origin, apiKey: apiKeyA }),
    });
    const call = async (id: number, name: string, args: Record<string, unknown>) => {
      const res = (await handler.handle({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name, arguments: args },
      })) as { result: { isError?: boolean; content: Array<{ text: string }> } };
      return res.result;
    };
    try {
      const opened = await call(1, "browser_open", { url: `${app.origin}/`, allow: [app.origin] });
      expect(opened.isError).toBeUndefined();
      const { sessionId } = JSON.parse(opened.content[0]?.text ?? "{}") as { sessionId: string };

      const started = await call(2, "browser_trace", {
        sessionId,
        action: "start",
        traceId: "mcp-trace-1",
      });
      expect(started.isError).toBeUndefined();

      const clicked = await call(3, "browser_act", {
        sessionId,
        steps: [{ op: "click", target: "#loadBtn" }],
      });
      expect(clicked.isError).toBeUndefined();

      const stopped = await call(4, "browser_trace", {
        sessionId,
        action: "stop",
        out: "mcp-trace-1.belljartrace",
      });
      expect(stopped.isError).toBeUndefined();
      const stopMeta = JSON.parse(stopped.content[0]?.text ?? "{}") as {
        traceId: string;
        path: string;
        sha256: string;
      };
      expect(stopMeta.traceId).toBe("mcp-trace-1");
      expect(existsSync(stopMeta.path)).toBe(true);

      // Path traversal out of outputDir must be refused.
      const badPath = await call(5, "browser_trace", {
        sessionId,
        action: "download",
        traceId: "mcp-trace-1",
        out: "../../escape.belljartrace",
      });
      expect(badPath.isError).toBe(true);

      // Deterministic zero-LLM hermetic replay by traceId (uses server-verified pubkey!).
      const hitsBefore = app.apiHits;
      const hermeticReply = await call(6, "browser_trace_replay", {
        sessionId,
        traceId: "mcp-trace-1",
        mode: "hermetic",
      });
      expect(hermeticReply.isError).toBeUndefined();
      expect(app.apiHits).toBe(hitsBefore);

      // Compiled replay on live Chrome session by traceId.
      const compiledReply = await call(7, "browser_trace_replay", {
        sessionId,
        traceId: "mcp-trace-1",
        mode: "compiled",
      });
      expect(compiledReply.isError).toBeUndefined();

      const closed = await call(8, "browser_close", { sessionId });
      expect(closed.isError).toBeUndefined();
    } finally {
      await handler.close();
    }
  }, 60_000);
});
