import { describe, expect, test } from "bun:test";
import { once } from "node:events";
import http from "node:http";
import type net from "node:net";
import { WIRE_LIMITS, WS_CLOSE_CODES } from "@belljar/contracts";
import { LocalLeaseProvider } from "@belljar/engine";
import { type CdpBridgeAuditEvent, createCdpBridgeServer, evaluateCdpPolicy } from "../src/index.ts";
import { CDP_FORBIDDEN_ERROR_CODE, redactBridgeUrl } from "../src/policy.ts";

interface WsRpcClient {
  send(
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
  ): Promise<Record<string, unknown>>;
  sendRaw(
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
  ): Promise<{
    result?: Record<string, unknown>;
    error?: { code: number; message: string };
  }>;
  waitEvent(method: string, timeoutMs?: number): Promise<Record<string, unknown>>;
  sendText(text: string): void;
  closed: Promise<{ code: number; reason: string }>;
  close(): void;
}

type BunWebSocketConstructor = new (url: string, options?: { headers?: Record<string, string> }) => WebSocket;

async function connectBridgeWs(url: string, headers?: Record<string, string>): Promise<WsRpcClient> {
  const WsCtor = WebSocket as unknown as BunWebSocketConstructor;
  const ws = headers ? new WsCtor(url, { headers }) : new WebSocket(url);
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("error", () => reject(new Error("WebSocket upgrade rejected")), { once: true });
  });

  let nextId = 1;
  const pending = new Map<
    number,
    (msg: { result?: Record<string, unknown>; error?: { code: number; message: string } }) => void
  >();
  const eventQueue: Array<{ method: string; params: Record<string, unknown> }> = [];
  const eventWaiters: Array<{
    method: string;
    resolve: (params: Record<string, unknown>) => void;
  }> = [];

  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    ws.addEventListener(
      "close",
      (ev) => {
        resolve({ code: ev.code, reason: ev.reason });
      },
      { once: true },
    );
  });

  ws.addEventListener("message", (ev) => {
    const parsed = JSON.parse(String(ev.data)) as {
      id?: number;
      method?: string;
      params?: Record<string, unknown>;
      result?: Record<string, unknown>;
      error?: { code: number; message: string };
    };
    if (typeof parsed.id === "number") {
      const fn = pending.get(parsed.id);
      if (fn) {
        pending.delete(parsed.id);
        fn({
          ...(parsed.result ? { result: parsed.result } : {}),
          ...(parsed.error ? { error: parsed.error } : {}),
        });
      }
      return;
    }
    if (parsed.method) {
      const waiterIdx = eventWaiters.findIndex((w) => w.method === parsed.method);
      if (waiterIdx !== -1) {
        const waiter = eventWaiters.splice(waiterIdx, 1)[0]!;
        waiter.resolve(parsed.params ?? {});
      } else {
        eventQueue.push({ method: parsed.method, params: parsed.params ?? {} });
      }
    }
  });

  const sendRaw = (
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
  ): Promise<{ result?: Record<string, unknown>; error?: { code: number; message: string } }> => {
    const id = nextId++;
    return new Promise((resolve) => {
      pending.set(id, resolve);
      const payload: Record<string, unknown> = { id, method };
      if (params) payload.params = params;
      if (sessionId) payload.sessionId = sessionId;
      ws.send(JSON.stringify(payload));
    });
  };

  return {
    sendRaw,
    async send(method, params, sessionId) {
      const res = await sendRaw(method, params, sessionId);
      if (res.error) throw new Error(`CDP ${method} error (${res.error.code}): ${res.error.message}`);
      return res.result ?? {};
    },
    waitEvent(method, timeoutMs = 3_000) {
      const idx = eventQueue.findIndex((e) => e.method === method);
      if (idx !== -1) {
        return Promise.resolve(eventQueue.splice(idx, 1)[0]!.params);
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const i = eventWaiters.findIndex((w) => w.resolve === wrapped);
          if (i !== -1) eventWaiters.splice(i, 1);
          reject(new Error(`Timed out waiting for event ${method}`));
        }, timeoutMs);
        const wrapped = (params: Record<string, unknown>) => {
          clearTimeout(timer);
          resolve(params);
        };
        eventWaiters.push({ method, resolve: wrapped });
      });
    },
    sendText(text) {
      ws.send(text);
    },
    closed,
    close() {
      ws.close();
    },
  };
}

describe("packages/bridge policy & authenticated CDP WebSocket bridge", () => {
  test("evaluateCdpPolicy enforces observer read-only allowlist and owner host-isolation bounds", () => {
    // Observer allowlist vs rejections
    expect(evaluateCdpPolicy("DOM.getDocument", undefined, { role: "observer" }).allowed).toBe(true);
    expect(evaluateCdpPolicy("Page.getFrameTree", undefined, { role: "observer" }).allowed).toBe(true);
    expect(
      evaluateCdpPolicy("Page.navigate", { url: "https://example.test" }, { role: "observer" }).allowed,
    ).toBe(false);
    expect(evaluateCdpPolicy("Input.dispatchMouseEvent", {}, { role: "observer" }).allowed).toBe(false);
    expect(evaluateCdpPolicy("Runtime.evaluate", { expression: "1+1" }, { role: "observer" }).allowed).toBe(
      false,
    );
    expect(
      evaluateCdpPolicy("Network.setCookie", { name: "a", value: "b" }, { role: "observer" }).allowed,
    ).toBe(false);

    // Owner quiet-CDP Runtime.enable gate
    expect(evaluateCdpPolicy("Runtime.enable", undefined, { role: "owner" }).allowed).toBe(false);
    expect(
      evaluateCdpPolicy("Runtime.enable", undefined, { role: "owner", allowRawRuntimeEnable: true }).allowed,
    ).toBe(true);

    // Owner host-escape blocks
    expect(evaluateCdpPolicy("SystemInfo.getInfo", undefined, { role: "owner" }).allowed).toBe(false);
    expect(evaluateCdpPolicy("Browser.close", undefined, { role: "owner" }).allowed).toBe(false);
    expect(evaluateCdpPolicy("Browser.getBrowserCommandLine", undefined, { role: "owner" }).allowed).toBe(
      false,
    );
    expect(evaluateCdpPolicy("Target.exposeDevToolsProtocol", {}, { role: "owner" }).allowed).toBe(false);
    expect(evaluateCdpPolicy("Page.navigate", { url: "file:///etc/passwd" }, { role: "owner" }).allowed).toBe(
      false,
    );
    expect(
      evaluateCdpPolicy("Page.navigate", { url: "https://example.test" }, { role: "owner" }).allowed,
    ).toBe(true);

    // Download path confinement
    expect(
      evaluateCdpPolicy(
        "Browser.setDownloadBehavior",
        { behavior: "allow", downloadPath: "/tmp/other" },
        { role: "owner", allowedDownloadDir: "/tmp/lease-dl" },
      ).allowed,
    ).toBe(false);
    expect(
      evaluateCdpPolicy(
        "Browser.setDownloadBehavior",
        { behavior: "allow", downloadPath: "/tmp/lease-dl/../escape" },
        { role: "owner", allowedDownloadDir: "/tmp/lease-dl" },
      ).allowed,
    ).toBe(false);
    expect(
      evaluateCdpPolicy(
        "Browser.setDownloadBehavior",
        { behavior: "allow", downloadPath: "/tmp/lease-dl/sub" },
        { role: "owner", allowedDownloadDir: "/tmp/lease-dl" },
      ).allowed,
    ).toBe(true);

    // Token and ticket URL redaction
    expect(redactBridgeUrl("/cdp/lease-1?token=secret_123&foo=bar")).toBe(
      "/cdp/lease-1?token=%5BREDACTED%5D&foo=bar",
    );
    expect(redactBridgeUrl("ws://127.0.0.1:9999/cdp/l1?token=pbct_super_secret")).not.toContain(
      "pbct_super_secret",
    );
    expect(redactBridgeUrl("/cdp/json/version?ticket=belljar_t1_abc_secret")).toBe(
      "/cdp/json/version?ticket=%5BREDACTED%5D",
    );

    // Compat-only Audits.enable and Performance.enable; other Audits.* and quiet/observer stay denied
    expect(evaluateCdpPolicy("Audits.enable", undefined, { role: "owner" }).allowed).toBe(false);
    expect(evaluateCdpPolicy("Audits.enable", undefined, { role: "observer" }).allowed).toBe(false);
    expect(
      evaluateCdpPolicy("Audits.enable", undefined, { role: "owner", allowRawRuntimeEnable: true }),
    ).toEqual({ allowed: true, targetScope: "session" });
    expect(
      evaluateCdpPolicy("Audits.disable", undefined, { role: "owner", allowRawRuntimeEnable: true }).allowed,
    ).toBe(false);
    expect(
      evaluateCdpPolicy("Audits.getEncodedResponse", undefined, {
        role: "owner",
        allowRawRuntimeEnable: true,
      }).allowed,
    ).toBe(false);
    expect(
      evaluateCdpPolicy("Audits.checkContrast", undefined, { role: "owner", allowRawRuntimeEnable: true })
        .allowed,
    ).toBe(false);
    expect(evaluateCdpPolicy("Performance.enable", undefined, { role: "owner" }).allowed).toBe(false);
    expect(
      evaluateCdpPolicy("Performance.enable", undefined, { role: "owner", allowRawRuntimeEnable: true }),
    ).toEqual({ allowed: true, targetScope: "session" });
    expect(
      evaluateCdpPolicy("Performance.getMetrics", undefined, { role: "owner", allowRawRuntimeEnable: true })
        .allowed,
    ).toBe(false);

    // Extensions.* gets a typed confinement refusal until slice 09
    const extDecision = evaluateCdpPolicy(
      "Extensions.loadUnpacked",
      { path: "/tmp/ext" },
      {
        role: "owner",
        allowRawRuntimeEnable: true,
      },
    );
    expect(extDecision.allowed).toBe(false);
    if (!extDecision.allowed) {
      expect(extDecision.code).toBe(CDP_FORBIDDEN_ERROR_CODE);
      expect(extDecision.reason).toContain("extension_confinement_unavailable");
    }

    // Target.setDiscoverTargets is allowed read-only for owner and observer
    expect(evaluateCdpPolicy("Target.setDiscoverTargets", { discover: true }, { role: "owner" })).toEqual({
      allowed: true,
      targetScope: "browser",
    });
    expect(evaluateCdpPolicy("Target.setDiscoverTargets", { discover: true }, { role: "observer" })).toEqual({
      allowed: true,
      targetScope: "browser",
    });
  });

  test("authenticated CDP bridge serves /json/version, /json/list, WS JSON-RPC, observer fencing, and immediate revocation close", async () => {
    const fixture = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        "<!doctype html><html><head><title>Bridge Test</title></head><body><h1>Hello Bridge</h1></body></html>",
      );
    });
    fixture.listen(0, "127.0.0.1");
    await once(fixture, "listening");
    const fixtureOrigin = `http://127.0.0.1:${(fixture.address() as net.AddressInfo).port}`;

    const provider = new LocalLeaseProvider({ warmPoolSize: 0, maxConcurrent: 2 });
    const audits: CdpBridgeAuditEvent[] = [];

    try {
      const deadline = Date.now() + 20_000;
      const pending = await provider.acquire(
        {
          principalId: "bridge-test-tenant",
          engineDigest: provider.engineInfo.digest,
          renderProfile: { mode: "headless-new", viewport: { width: 1280, height: 720 } },
          egressPolicy: { allowLoopbackOrigins: [fixtureOrigin] },
          deadlineMs: deadline,
        },
        "bridge-req-1",
        deadline,
      );
      expect(pending.ok).toBe(true);
      if (!pending.ok) return;

      const { lease, controlToken } = await provider.ready(pending);
      const ownerControl = await provider.openControl(lease, "full", { token: controlToken.token });

      const ownerBridge = await createCdpBridgeServer({
        control: ownerControl,
        leaseId: lease.leaseId,
        generation: lease.generation,
        role: "owner",
        tokenHash: controlToken.tokenHash,
        allowedDownloadDir: "/tmp/belljar-bridge-dl-test",
        onAudit: (ev) => audits.push(ev),
      });

      // Bridge object must NOT expose raw cdp
      expect("cdp" in (ownerBridge as unknown as Record<string, unknown>)).toBe(false);

      // 1. Missing and wrong tokens rejected with 401
      const noAuthRes = await fetch(`${ownerBridge.httpUrl}/json/version`);
      expect(noAuthRes.status).toBe(401);

      const wrongAuthRes = await fetch(`${ownerBridge.httpUrl}/json/version?token=wrong_secret_tok`);
      expect(wrongAuthRes.status).toBe(401);
      expect(JSON.stringify(audits)).not.toContain("wrong_secret_tok");

      // 2. Valid Bearer token serves /json/version and /json/list without echoing raw token
      const verRes = await fetch(`${ownerBridge.httpUrl}/json/version`, {
        headers: { authorization: `Bearer ${controlToken.token}` },
      });
      expect(verRes.status).toBe(200);
      const verJson = (await verRes.json()) as Record<string, string>;
      expect(verJson.Browser).toContain("Chrome/");
      expect(verJson.webSocketDebuggerUrl).toBe(ownerBridge.wsUrl);
      expect(JSON.stringify(verJson)).not.toContain(controlToken.token);

      const listRes = await fetch(`${ownerBridge.httpUrl}/json/list`, {
        headers: { authorization: `Bearer ${controlToken.token}` },
      });
      expect(listRes.status).toBe(200);
      const listJson = (await listRes.json()) as Array<Record<string, string>>;
      expect(listJson.length).toBe(1);
      expect(listJson[0]?.webSocketDebuggerUrl).toBe(ownerBridge.wsUrl);

      // 3. Unauthenticated WS upgrade fails
      await expect(connectBridgeWs(ownerBridge.wsUrl)).rejects.toThrow();

      // 4. Authenticated owner WS runs real CDP JSON-RPC (Target.setAutoAttach, Page.navigate, DOM.getDocument, Runtime.evaluate)
      const ownerWs = await connectBridgeWs(ownerBridge.wsUrl, {
        Authorization: `Bearer ${controlToken.token}`,
      });

      // Second concurrent owner WS must be rejected
      await expect(
        connectBridgeWs(ownerBridge.wsUrl, { Authorization: `Bearer ${controlToken.token}` }),
      ).rejects.toThrow();

      const autoAttachEventPromise = ownerWs.waitEvent("Target.attachedToTarget");
      await ownerWs.send("Target.setAutoAttach", {
        autoAttach: true,
        waitForDebuggerOnStart: false,
        flatten: true,
      });
      const attached = await autoAttachEventPromise;
      expect(typeof attached.sessionId).toBe("string");

      const targets = (await ownerWs.send("Target.getTargets")) as {
        targetInfos: Array<{ targetId: string }>;
      };
      expect(targets.targetInfos.length).toBeGreaterThanOrEqual(1);

      await ownerWs.send("Page.navigate", { url: `${fixtureOrigin}/` });
      await new Promise((resolve) => setTimeout(resolve, 150));

      const doc = (await ownerWs.send("DOM.getDocument", { depth: 2 })) as { root?: { nodeId?: number } };
      expect(typeof doc.root?.nodeId).toBe("number");

      const evalRes = (await ownerWs.send("Runtime.evaluate", {
        expression: "document.querySelector('h1')?.textContent",
        returnByValue: true,
      })) as { result?: { value?: string } };
      expect(evalRes.result?.value).toBe("Hello Bridge");

      // Quiet CDP: Runtime.enable rejected by default, privileged methods rejected with -32003
      const runtimeEnableErr = await ownerWs.sendRaw("Runtime.enable");
      expect(runtimeEnableErr.error?.code).toBe(CDP_FORBIDDEN_ERROR_CODE);

      const sysInfoErr = await ownerWs.sendRaw("SystemInfo.getInfo");
      expect(sysInfoErr.error?.code).toBe(CDP_FORBIDDEN_ERROR_CODE);

      const dragFileErr = await ownerWs.sendRaw("Input.dispatchDragEvent", {
        type: "drop",
        x: 10,
        y: 10,
        data: { items: [], files: ["/etc/passwd"] },
      });
      expect(dragFileErr.error?.code).toBe(CDP_FORBIDDEN_ERROR_CODE);

      const browserCloseErr = await ownerWs.sendRaw("Browser.close");
      expect(browserCloseErr.error?.code).toBe(CDP_FORBIDDEN_ERROR_CODE);

      const fileNavErr = await ownerWs.sendRaw("Page.navigate", { url: "file:///etc/passwd" });
      expect(fileNavErr.error?.code).toBe(CDP_FORBIDDEN_ERROR_CODE);

      // 5. Observer bridge: read-only succeeds, mutations rejected, token revocation closes WS immediately
      const obsToken = provider.issueControlToken(lease.leaseId, lease.generation, {
        role: "observer",
        capability: "read",
      });
      const obsControl = await provider.openControl(lease, "read", {
        token: obsToken.token,
        role: "observer",
      });
      const obsBridge = await createCdpBridgeServer({
        control: obsControl,
        leaseId: lease.leaseId,
        generation: lease.generation,
        role: "observer",
        tokenHash: obsToken.tokenHash,
      });

      const obsWs = await connectBridgeWs(`${obsBridge.wsUrl}?token=${encodeURIComponent(obsToken.token)}`);
      const obsDoc = (await obsWs.send("DOM.getDocument", { depth: 1 })) as { root?: { nodeId?: number } };
      expect(typeof obsDoc.root?.nodeId).toBe("number");

      const obsNavErr = await obsWs.sendRaw("Page.navigate", { url: `${fixtureOrigin}/other` });
      expect(obsNavErr.error?.code).toBe(CDP_FORBIDDEN_ERROR_CODE);

      const obsEvalErr = await obsWs.sendRaw("Runtime.evaluate", { expression: "1+1" });
      expect(obsEvalErr.error?.code).toBe(CDP_FORBIDDEN_ERROR_CODE);

      const obsCookieErr = await obsWs.sendRaw("Network.setCookie", {
        name: "x",
        value: "1",
        domain: "127.0.0.1",
      });
      expect(obsCookieErr.error?.code).toBe(CDP_FORBIDDEN_ERROR_CODE);

      // Revoking observer token immediately closes active observer WS!
      expect(provider.revokeControlToken(lease.leaseId, obsToken.tokenId)).toBe(true);
      const obsCloseInfo = await obsWs.closed;
      expect(obsCloseInfo.code).toBe(4001);
      expect(obsBridge.isClosed).toBe(true);

      // Ending lease immediately closes active owner WS!
      await provider.end(lease.leaseId, lease.generation, "completed");
      const ownerCloseInfo = await ownerWs.closed;
      expect(ownerCloseInfo.code).toBe(4001);
      expect(ownerBridge.isClosed).toBe(true);
    } finally {
      await provider.close();
      await new Promise<void>((resolve) => fixture.close(() => resolve()));
    }
    expect(provider.liveTrackedPids).toEqual([]);
  });

  test("bridge rejects JSON null/non-object payloads cleanly with -32600 without crashing and rechecks token before forwarding events", async () => {
    const provider = new LocalLeaseProvider({ warmPoolSize: 0, maxConcurrent: 1 });
    try {
      const deadline = Date.now() + 20_000;
      const pending = await provider.acquire(
        {
          principalId: "bridge-p14-p15",
          engineDigest: provider.engineInfo.digest,
          renderProfile: { mode: "headless-new", viewport: { width: 1280, height: 720 } },
          egressPolicy: {},
          deadlineMs: deadline,
        },
        "bridge-p14-req",
        deadline,
      );
      expect(pending.ok).toBe(true);
      if (!pending.ok) return;

      const { lease, controlToken } = await provider.ready(pending);
      const ownerControl = await provider.openControl(lease, "full", { token: controlToken.token });

      // Send JSON null, array, primitive, and malformed JSON over authenticated WS.
      const ownerBridge = await createCdpBridgeServer({
        control: ownerControl,
        leaseId: lease.leaseId,
        generation: lease.generation,
        role: "owner",
        tokenHash: controlToken.tokenHash,
      });

      const WsCtor = WebSocket as unknown as BunWebSocketConstructor;
      const rawWs = new WsCtor(ownerBridge.wsUrl, {
        headers: { Authorization: `Bearer ${controlToken.token}` },
      });
      await new Promise<void>((resolve, reject) => {
        rawWs.addEventListener("open", () => resolve(), { once: true });
        rawWs.addEventListener("error", () => reject(new Error("WS failed")), { once: true });
      });

      const nextRawReply = (): Promise<Record<string, unknown>> =>
        new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("Timed out waiting for WS JSON-RPC reply")), 3_000);
          rawWs.addEventListener(
            "message",
            (ev) => {
              clearTimeout(timer);
              resolve(JSON.parse(String(ev.data)) as Record<string, unknown>);
            },
            { once: true },
          );
        });

      const nullReplyP = nextRawReply();
      rawWs.send("null");
      const nullReply = (await nullReplyP) as { id?: unknown; error?: { code?: number; message?: string } };
      expect(nullReply.id).toBeNull();
      expect(nullReply.error?.code).toBe(-32600);

      const arrReplyP = nextRawReply();
      rawWs.send("[]");
      const arrReply = (await arrReplyP) as { error?: { code?: number } };
      expect(arrReply.error?.code).toBe(-32600);

      const parseErrP = nextRawReply();
      rawWs.send("{broken");
      const parseErr = (await parseErrP) as { error?: { code?: number } };
      expect(parseErr.error?.code).toBe(-32700);

      // Bridge must still be alive and process normal JSON-RPC cleanly on the same socket.
      const docReplyP = nextRawReply();
      rawWs.send(JSON.stringify({ id: 99, method: "DOM.getDocument", params: { depth: 1 } }));
      const docReply = (await docReplyP) as { id?: number; result?: { root?: { nodeId?: number } } };
      expect(docReply.id).toBe(99);
      expect(typeof docReply.result?.root?.nodeId).toBe("number");
      rawWs.close();
      await ownerBridge.close();

      // Custom verifyToken revoking dynamically stops CDP event forwarding and closes WS with 4001.
      const obsToken = provider.issueControlToken(lease.leaseId, lease.generation, {
        role: "observer",
        capability: "read",
      });
      const obsControl = await provider.openControl(lease, "read", {
        token: obsToken.token,
        role: "observer",
      });

      let allowObserverToken = true;
      const obsBridge = await createCdpBridgeServer({
        control: obsControl,
        leaseId: lease.leaseId,
        generation: lease.generation,
        role: "observer",
        tokenHash: obsToken.tokenHash,
        verifyToken: () =>
          allowObserverToken ? { ok: true, role: "observer" } : { ok: false, reason: "token_revoked" },
      });

      const obsWs = new WsCtor(`${obsBridge.wsUrl}?token=${encodeURIComponent(obsToken.token)}`);
      await new Promise<void>((resolve, reject) => {
        obsWs.addEventListener("open", () => resolve(), { once: true });
        obsWs.addEventListener("error", () => reject(new Error("Observer WS failed")), { once: true });
      });

      const receivedEventsAfterRevoke: string[] = [];
      const obsClosedPromise = new Promise<{ code: number; reason: string }>((resolve) => {
        obsWs.addEventListener("close", (ev) => resolve({ code: ev.code, reason: ev.reason }), {
          once: true,
        });
      });
      obsWs.addEventListener("message", (ev) => {
        if (!allowObserverToken) {
          receivedEventsAfterRevoke.push(String(ev.data));
        }
      });

      // Dynamically revoke token without closing obsControl, then trigger Page events via ownerControl.
      allowObserverToken = false;
      await ownerControl.evaluateIsolated("window.location.hash = '#revoked-event-trigger'");

      const closeInfo = await Promise.race([
        obsClosedPromise,
        new Promise<never>((_, reject) =>
          setTimeout(
            () => reject(new Error("Observer WS was not closed on event after token revocation")),
            3_000,
          ),
        ),
      ]);
      expect(closeInfo.code).toBe(4001);
      expect(receivedEventsAfterRevoke).toEqual([]);

      await obsBridge.close();
      await provider.end(lease.leaseId, lease.generation, "completed");
    } finally {
      await provider.close();
    }
    expect(provider.liveTrackedPids).toEqual([]);
  });

  test("local bridge enforces the gateway limits: frame cap, in-flight cap, download clamp, session-owned auto-attach", async () => {
    const provider = new LocalLeaseProvider({ warmPoolSize: 0, maxConcurrent: 1 });
    const audits: CdpBridgeAuditEvent[] = [];
    try {
      const deadline = Date.now() + 20_000;
      const pending = await provider.acquire(
        {
          principalId: "bridge-gateway-limits",
          engineDigest: provider.engineInfo.digest,
          renderProfile: { mode: "headless-new", viewport: { width: 1280, height: 720 } },
          egressPolicy: {},
          deadlineMs: deadline,
        },
        "bridge-limits-req",
        deadline,
      );
      expect(pending.ok).toBe(true);
      if (!pending.ok) return;

      const { lease, controlToken } = await provider.ready(pending);
      const ownerControl = await provider.openControl(lease, "full", { token: controlToken.token });
      const bridge = await createCdpBridgeServer({
        control: ownerControl,
        leaseId: lease.leaseId,
        generation: lease.generation,
        role: "owner",
        tokenHash: controlToken.tokenHash,
        allowedDownloadDir: "/tmp/belljar-bridge-dl-test",
        onAudit: (ev) => audits.push(ev),
      });
      const ws = await connectBridgeWs(bridge.wsUrl, { Authorization: `Bearer ${controlToken.token}` });

      // Session-scoped Target.setAutoAttach on a session this lease does not own is refused.
      const foreign = await ws.sendRaw(
        "Target.setAutoAttach",
        { autoAttach: true, waitForDebuggerOnStart: false, flatten: true },
        "foreign-session-id",
      );
      expect(foreign.error?.code).toBe(CDP_FORBIDDEN_ERROR_CODE);

      // Playwright-style download paths are clamped into the lease directory instead of denied.
      for (const downloadPath of ["/tmp/playwright-artifacts-x", "/etc"]) {
        const res = await ws.sendRaw("Browser.setDownloadBehavior", { behavior: "allow", downloadPath });
        expect(res.error).toBeUndefined();
      }
      expect(audits.filter((a) => a.type === "cdp_denied")).toEqual([]);

      // Only MAX_CDP_IN_FLIGHT commands may be pending; the next one is refused immediately.
      const slow = Array.from({ length: WIRE_LIMITS.MAX_CDP_IN_FLIGHT + 1 }, () =>
        ws.sendRaw("Runtime.evaluate", {
          expression: "new Promise((r) => setTimeout(() => r(1), 1000))",
          awaitPromise: true,
          returnByValue: true,
        }),
      );
      const replies = await Promise.all(slow);
      const refused = replies.filter((r) => r.error?.message === "Too many in-flight CDP commands");
      expect(refused.length).toBe(1);
      expect(replies.at(-1)?.error?.message).toBe("Too many in-flight CDP commands");
      expect(replies.slice(0, -1).every((r) => r.error === undefined)).toBe(true);

      // A frame over MAX_CDP_FRAME_BYTES closes the socket with BACKPRESSURE.
      ws.sendText("x".repeat(WIRE_LIMITS.MAX_CDP_FRAME_BYTES + 1));
      expect((await ws.closed).code).toBe(WS_CLOSE_CODES.BACKPRESSURE);

      await bridge.close();
      await provider.end(lease.leaseId, lease.generation, "completed");
    } finally {
      await provider.close();
    }
    expect(provider.liveTrackedPids).toEqual([]);
  });

  test("local bridge supports /json/version/ trailing slash, short-lived loopback tickets, and live target tracking", async () => {
    const provider = new LocalLeaseProvider({ warmPoolSize: 0, maxConcurrent: 1 });
    const audits: CdpBridgeAuditEvent[] = [];
    try {
      const deadline = Date.now() + 20_000;
      const pending = await provider.acquire(
        {
          principalId: "bridge-slice06",
          engineDigest: provider.engineInfo.digest,
          renderProfile: { mode: "headless-new", viewport: { width: 1280, height: 720 } },
          egressPolicy: {},
          deadlineMs: deadline,
        },
        "bridge-slice06-req",
        deadline,
      );
      expect(pending.ok).toBe(true);
      if (!pending.ok) return;

      const { lease, controlToken } = await provider.ready(pending);
      const ownerControl = await provider.openControl(lease, "full", { token: controlToken.token });
      const bridge = await createCdpBridgeServer({
        control: ownerControl,
        leaseId: lease.leaseId,
        generation: lease.generation,
        role: "owner",
        tokenHash: controlToken.tokenHash,
        allowRawRuntimeEnable: true,
        onAudit: (ev) => audits.push(ev),
      });

      // Trailing-slash discovery and short-lived loopback ticket
      const shortTicket = bridge.issueTicket(80);
      expect(shortTicket.token.startsWith("belljar_t1_")).toBe(true);
      const verRes = await fetch(
        `${bridge.httpUrl}/json/version/?ticket=${encodeURIComponent(shortTicket.token)}`,
      );
      expect(verRes.status).toBe(200);
      const verJson = (await verRes.json()) as { webSocketDebuggerUrl: string };
      expect(verJson.webSocketDebuggerUrl).toContain("?ticket=");

      // API keys in query params are refused and redacted from audit logs
      const apiKeyRes = await fetch(`${bridge.httpUrl}/json/version?ticket=belljar_sk_secret_value`);
      expect(apiKeyRes.status).toBe(401);
      expect(JSON.stringify(audits)).not.toContain("belljar_sk_secret_value");

      // Expired ticket is refused with 410
      await new Promise((r) => setTimeout(r, 120));
      const expRes = await fetch(
        `${bridge.httpUrl}/json/version?ticket=${encodeURIComponent(shortTicket.token)}`,
      );
      expect(expRes.status).toBe(410);

      // Live target tracking via valid ticket WS: setDiscoverTargets, createTarget, activateTarget, closeTarget
      const liveTicket = bridge.issueTicket(15_000);
      const ws = await connectBridgeWs(liveTicket.wsUrl);
      await ws.send("Target.setDiscoverTargets", { discover: true });
      const created = (await ws.send("Target.createTarget", { url: "about:blank" })) as { targetId: string };
      expect(typeof created.targetId).toBe("string");

      const listRes = await fetch(
        `${bridge.httpUrl}/json/list/?ticket=${encodeURIComponent(liveTicket.token)}`,
      );
      expect(listRes.status).toBe(200);
      const listJson = (await listRes.json()) as Array<{ id: string }>;
      expect(listJson.length).toBe(2);

      // Activate and close second target; closing last remaining target must be refused
      await ws.send("Target.activateTarget", { targetId: created.targetId });
      const closedRes = await ws.send("Target.closeTarget", { targetId: created.targetId });
      expect(closedRes.success).toBe(true);

      const remaining = (await ws.send("Target.getTargets")) as { targetInfos: Array<{ targetId: string }> };
      expect(remaining.targetInfos.length).toBe(1);
      const lastCloseErr = await ws.sendRaw("Target.closeTarget", {
        targetId: remaining.targetInfos[0]!.targetId,
      });
      expect(lastCloseErr.error?.code).toBe(CDP_FORBIDDEN_ERROR_CODE);

      // Audits.enable allowed in compat; Audits.disable denied; Extensions.loadUnpacked typed refusal
      expect((await ws.sendRaw("Audits.enable")).error).toBeUndefined();
      expect((await ws.sendRaw("Audits.disable")).error?.code).toBe(CDP_FORBIDDEN_ERROR_CODE);
      const extErr = await ws.sendRaw("Extensions.loadUnpacked", { path: "/tmp/ext" });
      expect(extErr.error?.code).toBe(CDP_FORBIDDEN_ERROR_CODE);
      expect(extErr.error?.message).toContain("extension_confinement_unavailable");

      ws.close();
      await bridge.close();
      await provider.end(lease.leaseId, lease.generation, "completed");
    } finally {
      await provider.close();
    }
    expect(provider.liveTrackedPids).toEqual([]);
  });
});
