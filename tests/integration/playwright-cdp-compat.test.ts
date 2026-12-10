// SPDX-License-Identifier: Apache-2.0
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluateCdpPolicy } from "@belljar/bridge";
import {
  type ControlEndpoint,
  type ControlIssueReply,
  decodeControlRequest,
  formatGenerationEtag,
  HTTP_V1_ROUTES,
} from "@belljar/contracts";
import { startDaemon } from "@belljar/daemon";
import { createFleetRouterServer } from "@belljar/fleet";

interface CdpMessage {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
  sessionId?: string;
}

function createWsRpcClient(wsUrl: string, bearerToken: string) {
  const ws = new WebSocket(wsUrl, {
    headers: { authorization: `Bearer ${bearerToken}` },
  } as unknown as string[]);

  const events: CdpMessage[] = [];
  const pending = new Map<number, { resolve: (msg: CdpMessage) => void; reject: (err: Error) => void }>();
  let nextId = 1;

  const ready = new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("error", () => reject(new Error("WebSocket connect failed")), { once: true });
  });

  ws.addEventListener("message", (ev) => {
    const msg = JSON.parse(String(ev.data)) as CdpMessage;
    if (typeof msg.id === "number") {
      const entry = pending.get(msg.id);
      if (entry) {
        pending.delete(msg.id);
        entry.resolve(msg);
      }
      return;
    }
    events.push(msg);
  });

  return {
    ready,
    events,
    async send(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<CdpMessage> {
      await ready;
      const id = nextId++;
      return new Promise<CdpMessage>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`CDP timeout waiting for ${method} (id=${id})`));
        }, 5_000);
        pending.set(id, {
          resolve: (msg) => {
            clearTimeout(timer);
            resolve(msg);
          },
          reject: (err) => {
            clearTimeout(timer);
            reject(err);
          },
        });
        ws.send(
          JSON.stringify({
            id,
            method,
            ...(params ? { params } : {}),
            ...(sessionId ? { sessionId } : {}),
          }),
        );
      });
    },
    close() {
      ws.close();
    },
  };
}

describe("Playwright connectOverCDP protocol compatibility", () => {
  let daemon: ReturnType<typeof startDaemon>;
  let router: ReturnType<typeof createFleetRouterServer>;
  let workDir = "";
  const apiKey = "belljar_sk_pw_cdp_compat";
  const capKey = "belljar_cap_pw_cdp_compat";

  beforeAll(async () => {
    workDir = mkdtempSync(join(tmpdir(), "belljar-pw-cdp-"));
    daemon = startDaemon({
      nodeId: "node-pw-cdp",
      hostname: "127.0.0.1",
      port: 0,
      localProviderOptions: { warmPoolSize: 0, maxConcurrent: 4 },
      apiKeys: [
        {
          keyId: "k-pw",
          key: apiKey,
          principalId: "tenant-pw",
          capabilityCeiling: "full",
          allowPublicInternet: false,
          allowAnyLoopback: true,
        },
      ],
      capacityReaderKeys: [capKey],
    });

    router = createFleetRouterServer({
      hostname: "127.0.0.1",
      port: 0,
      routeSecret: randomBytes(32).toString("hex"),
      intentsDbPath: join(workDir, "intents.sqlite"),
      nodes: [{ nodeId: "node-pw-cdp", origin: daemon.origin, capacityKey: capKey }],
      apiKeyPrincipals: [{ key: apiKey, principalId: "tenant-pw", keyId: "k-pw" }],
    });
    await router.router.pool.pollAllNow();
  });

  afterAll(async () => {
    await router.close();
    await daemon.close();
    if (workDir) rmSync(workDir, { recursive: true, force: true });
  });

  test("decodeControlRequest accepts compatibility on cdp_owner and rejects it on other scopes", () => {
    expect(decodeControlRequest({ op: "issue", scope: "cdp_owner", compatibility: "playwright" })).toEqual({
      ok: true,
      value: { op: "issue", scope: "cdp_owner", compatibility: "playwright" },
    });
    expect(decodeControlRequest({ op: "issue", scope: "cdp_owner", compatibility: "quiet" })).toEqual({
      ok: true,
      value: { op: "issue", scope: "cdp_owner", compatibility: "quiet" },
    });
    expect(decodeControlRequest({ op: "issue", scope: "cdp_owner", compatibility: "invalid" }).ok).toBe(
      false,
    );
    expect(decodeControlRequest({ op: "issue", scope: "cdp_observer", compatibility: "playwright" }).ok).toBe(
      false,
    );
    expect(evaluateCdpPolicy("Inspector.enable", undefined, { role: "owner" }).allowed).toBe(true);
    expect(evaluateCdpPolicy("Inspector.enable", undefined, { role: "observer" }).allowed).toBe(false);
  });

  test("direct daemon and FleetRouter complete the full Playwright connectOverCDP handshake sequence", async () => {
    for (const [label, origin] of [
      ["direct-daemon", daemon.origin],
      ["fleet-router", router.origin],
    ] as const) {
      const createRes = await fetch(`${origin}${HTTP_V1_ROUTES.leases}?waitMs=5000`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiKey}`,
          "content-type": "application/json",
          "idempotency-key": `idem-pw-${label}-${Date.now()}`,
        },
        body: JSON.stringify({ ttlMs: 30_000 }),
      });
      expect([201, 202]).toContain(createRes.status);
      const created = (await createRes.json()) as {
        handle: string;
        status: { state: string; generation: number; ready?: unknown; owner?: { token: string } };
      };

      let status = created.status;
      const readyDeadline = Date.now() + 15_000;
      while ((!status.ready || !status.owner) && Date.now() < readyDeadline) {
        const pollRes = await fetch(`${origin}${HTTP_V1_ROUTES.lease(created.handle)}?waitMs=2000`, {
          headers: { authorization: `Bearer ${apiKey}` },
        });
        expect(pollRes.status).toBe(200);
        status = (await pollRes.json()) as typeof status;
      }
      expect(status.state).toBe("leased");
      expect(status.owner?.token).toBeDefined();

      try {
        const attachRes = await fetch(`${origin}${HTTP_V1_ROUTES.leaseControl(created.handle)}`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${status.owner!.token}`,
            "content-type": "application/json",
            "if-match": formatGenerationEtag(status.generation),
          },
          body: JSON.stringify({ op: "attach", capability: "full" }),
        });
        expect(attachRes.status).toBe(200);
        const attached = (await attachRes.json()) as { grant: { token: string } };

        // 1. Default compatibility ("quiet") keeps Runtime.enable blocked
        const quietIssueRes = await fetch(`${origin}${HTTP_V1_ROUTES.leaseControl(created.handle)}`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${attached.grant.token}`,
            "content-type": "application/json",
            "if-match": formatGenerationEtag(status.generation),
          },
          body: JSON.stringify({ op: "issue", scope: "cdp_owner" }),
        });
        expect(quietIssueRes.status).toBe(201);
        const quietIssued = (await quietIssueRes.json()) as ControlIssueReply;
        const quietEndpoint = quietIssued.endpoint as Extract<
          ControlEndpoint,
          { scope: "cdp_owner" | "cdp_observer" }
        >;
        expect(quietEndpoint.cdpBasePath).toBe(HTTP_V1_ROUTES.leaseCdpBase(created.handle));

        // 2. Trailing-slash HTTP discovery routes (/json/version/, /json/list/, /json/) work on cdpBasePath
        const verSlash = await fetch(`${origin}${quietEndpoint.cdpBasePath}/json/version/`, {
          headers: { authorization: `Bearer ${quietIssued.grant.token}` },
        });
        expect(verSlash.status).toBe(200);
        const verJson = (await verSlash.json()) as { webSocketDebuggerUrl: string };
        expect(verJson.webSocketDebuggerUrl).toContain(HTTP_V1_ROUTES.leaseCdpWs(created.handle));

        const listSlash = await fetch(`${origin}${quietEndpoint.cdpBasePath}/json/list/`, {
          headers: { authorization: `Bearer ${quietIssued.grant.token}` },
        });
        expect(listSlash.status).toBe(200);
        const listJson = (await listSlash.json()) as Array<{ webSocketDebuggerUrl: string }>;
        expect(listJson.length).toBeGreaterThanOrEqual(1);
        expect(listJson[0]?.webSocketDebuggerUrl).toBe(verJson.webSocketDebuggerUrl);

        const jsonSlash = await fetch(`${origin}${quietEndpoint.cdpBasePath}/json/`, {
          headers: { authorization: `Bearer ${quietIssued.grant.token}` },
        });
        expect(jsonSlash.status).toBe(200);

        const quietWs = createWsRpcClient(verJson.webSocketDebuggerUrl, quietIssued.grant.token);
        try {
          const quietRuntime = await quietWs.send("Runtime.enable");
          expect(quietRuntime.error?.code).toBe(-32003);
        } finally {
          quietWs.close();
        }

        // 3. Explicit compatibility: "playwright" enables full unmodified Playwright handshake
        const pwIssueRes = await fetch(`${origin}${HTTP_V1_ROUTES.leaseControl(created.handle)}`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${attached.grant.token}`,
            "content-type": "application/json",
            "if-match": formatGenerationEtag(status.generation),
          },
          body: JSON.stringify({ op: "issue", scope: "cdp_owner", compatibility: "playwright" }),
        });
        expect(pwIssueRes.status).toBe(201);
        const pwIssued = (await pwIssueRes.json()) as ControlIssueReply;
        const pwEndpoint = pwIssued.endpoint as Extract<
          ControlEndpoint,
          { scope: "cdp_owner" | "cdp_observer" }
        >;

        const pwVerRes = await fetch(`${origin}${pwEndpoint.cdpBasePath}/json/version/`, {
          headers: { authorization: `Bearer ${pwIssued.grant.token}` },
        });
        expect(pwVerRes.status).toBe(200);
        const pwVer = (await pwVerRes.json()) as { webSocketDebuggerUrl: string };

        const pwWs = createWsRpcClient(pwVer.webSocketDebuggerUrl, pwIssued.grant.token);
        try {
          // Frame 1: Browser.getVersion
          const browserVer = await pwWs.send("Browser.getVersion");
          expect(browserVer.error).toBeUndefined();

          // Frame 2: browser-scoped Target.setAutoAttach -> emits exactly one Target.attachedToTarget
          const autoAttachBrowser = await pwWs.send("Target.setAutoAttach", {
            autoAttach: true,
            waitForDebuggerOnStart: true,
            flatten: true,
          });
          expect(autoAttachBrowser.error).toBeUndefined();
          const attachedEvents1 = pwWs.events.filter((e) => e.method === "Target.attachedToTarget");
          expect(attachedEvents1.length).toBe(1);
          const primarySessionId = String(attachedEvents1[0]?.params?.sessionId ?? "");
          expect(primarySessionId.length).toBeGreaterThan(0);

          // Frame 3: Browser.setDownloadBehavior with external /tmp/playwright-artifacts-* path is safely clamped
          const dlRes = await pwWs.send("Browser.setDownloadBehavior", {
            behavior: "allowAndName",
            downloadPath: "/tmp/playwright-artifacts-eRZX2U",
            eventsEnabled: true,
          });
          expect(dlRes.error).toBeUndefined();

          // Frame 8: Runtime.enable allowed under compatibility: "playwright"
          const rtRes = await pwWs.send("Runtime.enable", {}, primarySessionId);
          expect(rtRes.error).toBeUndefined();

          // Frame 11: session-scoped Target.setAutoAttach MUST NOT re-emit Target.attachedToTarget
          const autoAttachSession = await pwWs.send(
            "Target.setAutoAttach",
            { autoAttach: true, waitForDebuggerOnStart: true, flatten: true },
            primarySessionId,
          );
          expect(autoAttachSession.error).toBeUndefined();
          const attachedEvents2 = pwWs.events.filter((e) => e.method === "Target.attachedToTarget");
          expect(attachedEvents2.length).toBe(1);

          // Frame 16: Inspector.enable allowed for cdp_owner
          const inspRes = await pwWs.send("Inspector.enable", {}, primarySessionId);
          expect(inspRes.error).toBeUndefined();
        } finally {
          pwWs.close();
        }
      } finally {
        await fetch(`${origin}${HTTP_V1_ROUTES.lease(created.handle)}?reason=completed`, {
          method: "DELETE",
          headers: {
            authorization: `Bearer ${apiKey}`,
            "if-match": formatGenerationEtag(status.generation),
          },
        });
      }
    }
  }, 30_000);

  test("evaluateCdpPolicy still blocks raw external downloadPath when unclamped", () => {
    const isolatedDir = mkdtempSync(join(tmpdir(), "belljar-clamp-unit-"));
    try {
      const rawDecision = evaluateCdpPolicy(
        "Browser.setDownloadBehavior",
        { behavior: "allowAndName", downloadPath: "/tmp/playwright-artifacts-evil", eventsEnabled: true },
        { role: "owner", allowedDownloadDir: isolatedDir },
      );
      expect(rawDecision.allowed).toBe(false);
      const clampedDecision = evaluateCdpPolicy(
        "Browser.setDownloadBehavior",
        { behavior: "allowAndName", downloadPath: isolatedDir, eventsEnabled: true },
        { role: "owner", allowedDownloadDir: isolatedDir },
      );
      expect(clampedDecision.allowed).toBe(true);
    } finally {
      rmSync(isolatedDir, { recursive: true, force: true });
    }
  });
});
