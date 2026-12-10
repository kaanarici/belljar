// SPDX-License-Identifier: Apache-2.0
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
  assert,
  CDP_FORBIDDEN_ERROR_CODE,
  connectEvalCdpWs,
  type EvalWsClient,
  type TortureScenario,
} from "../context.ts";

export const cdpBridgeScenario: TortureScenario = {
  id: 11,
  name: "Authenticated CDP Bridge compat & auth/observer/revocation fencing",
  async run(ctx) {
    let ownerWs: EvalWsClient | undefined;
    await ctx.withSession(
      {
        principalId: "eval-cdp-bridge",
        egressPolicy: { allowLoopbackOrigins: [ctx.cluster.primaryOrigin] },
        enableDownloads: true,
      },
      async (session) => {
        const ownerBridge = await session.openCdpEndpoint({ role: "owner" });

        // Unauthenticated and wrong-token discovery probes rejected with 401
        assert(
          (await fetch(`${ownerBridge.httpUrl}/json/version`)).status === 401,
          "Missing token must return 401",
        );
        assert(
          (await fetch(`${ownerBridge.httpUrl}/json/list?token=bad_secret_token`)).status === 401,
          "Wrong token must return 401",
        );

        // Authenticated /json/version and /json/list return valid discovery JSON with zero leaked token
        const verRes = await fetch(`${ownerBridge.httpUrl}/json/version`, {
          headers: { authorization: `Bearer ${ownerBridge.token}` },
        });
        assert(verRes.status === 200, `Expected /json/version 200, got ${verRes.status}`);
        const verJson = (await verRes.json()) as Record<string, string>;
        assert(verJson.Browser?.startsWith("Chrome/"), "Missing Chrome Browser version");
        assert(verJson.webSocketDebuggerUrl === ownerBridge.wsUrl, "Unexpected webSocketDebuggerUrl");
        assert(!JSON.stringify(verJson).includes(ownerBridge.token), "Raw token leaked into /json/version!");

        const listRes = await fetch(`${ownerBridge.httpUrl}/json/list`, {
          headers: { authorization: `Bearer ${ownerBridge.token}` },
        });
        assert(listRes.status === 200, `Expected /json/list 200, got ${listRes.status}`);
        const listJson = (await listRes.json()) as Array<{ webSocketDebuggerUrl?: string }>;
        assert(
          listJson.length === 1 && listJson[0]?.webSocketDebuggerUrl === ownerBridge.wsUrl,
          "Invalid /json/list",
        );

        // Unauthenticated WS upgrade rejected
        let unauthWsRejected = false;
        try {
          await connectEvalCdpWs(ownerBridge.wsUrl);
        } catch {
          unauthWsRejected = true;
        }
        assert(unauthWsRejected, "Unauthenticated CDP WebSocket must be rejected");

        // Authenticated owner WS executes real CDP protocol handshake + commands
        ownerWs = await connectEvalCdpWs(ownerBridge.wsUrl, {
          Authorization: `Bearer ${ownerBridge.token}`,
        });

        // Second concurrent owner WS rejected (single-owner fencing)
        let secondOwnerWsRejected = false;
        try {
          await connectEvalCdpWs(ownerBridge.wsUrl, {
            Authorization: `Bearer ${ownerBridge.token}`,
          });
        } catch {
          secondOwnerWsRejected = true;
        }
        assert(secondOwnerWsRejected, "Second concurrent owner WS must be rejected");

        const autoAttachPromise = ownerWs.waitEvent("Target.attachedToTarget");
        await ownerWs.send("Target.setAutoAttach", {
          autoAttach: true,
          waitForDebuggerOnStart: false,
          flatten: true,
        });
        const attached = await autoAttachPromise;
        assert(typeof attached.sessionId === "string", "Expected Target.attachedToTarget sessionId");

        const targets = (await ownerWs.send("Target.getTargets")) as {
          targetInfos: Array<{ targetId: string }>;
        };
        assert(targets.targetInfos.length >= 1, "Expected >=1 lease target");

        await ownerWs.send("Page.navigate", { url: `${ctx.cluster.primaryOrigin}/bench` });
        await new Promise((resolve) => setTimeout(resolve, 180));

        const doc = (await ownerWs.send("DOM.getDocument", { depth: 2 })) as { root?: { nodeId?: number } };
        assert(typeof doc.root?.nodeId === "number", "DOM.getDocument must return root nodeId");

        const evalOut = (await ownerWs.send("Runtime.evaluate", {
          expression: "document.querySelector('h1')?.textContent",
          returnByValue: true,
        })) as { result?: { value?: string } };
        assert(
          evalOut.result?.value?.includes("Bench Interactive Surface"),
          `Unexpected Runtime.evaluate result: ${String(evalOut.result?.value)}`,
        );

        // Quiet CDP + host-isolation blocks
        for (const [method, params] of [
          ["Runtime.enable", undefined],
          ["SystemInfo.getInfo", undefined],
          ["Browser.close", undefined],
          ["Page.navigate", { url: "file:///etc/passwd" }],
        ] as Array<[string, Record<string, unknown> | undefined]>) {
          const denied = await ownerWs.sendRaw(method, params);
          assert(
            denied.error?.code === CDP_FORBIDDEN_ERROR_CODE,
            `Expected ${method} to be blocked with ${CDP_FORBIDDEN_ERROR_CODE}, got ${JSON.stringify(denied)}`,
          );
        }

        // Owner download path escape is clamped into the lease download dir, never honored
        const clamped = await ownerWs.sendRaw("Browser.setDownloadBehavior", {
          behavior: "allow",
          downloadPath: "/etc",
          eventsEnabled: true,
        });
        assert(!clamped.error, `Owner setDownloadBehavior must be clamped, got ${JSON.stringify(clamped)}`);
        const downloadDir = session.downloadDirectory;
        assert(downloadDir, "Download directory must be provisioned");
        await ownerWs.send("Page.navigate", { url: `${ctx.cluster.primaryOrigin}/download` });
        await new Promise((resolve) => setTimeout(resolve, 180));
        const dlPromise = session.waitForDownload(8_000);
        await ownerWs.send("Runtime.evaluate", {
          expression: "document.getElementById('download-btn').click()",
        });
        const dl = await dlPromise;
        assert(dl.state === "completed", `Expected completed download, got ${dl.state}`);
        assert(
          dirname(resolve(dl.filePath)) === resolve(downloadDir) && existsSync(dl.filePath),
          `Download escaped lease dir: ${dl.filePath}`,
        );
        assert(!existsSync(`/etc/${dl.suggestedFilename}`), "Download must never land in /etc");

        // Observer CDP bridge: read-only allowed, mutations blocked, revocation closes WS immediately
        const obsBridge = await session.openCdpEndpoint({ role: "observer" });
        const obsWs = await connectEvalCdpWs(obsBridge.wsUrl, {
          Authorization: `Bearer ${obsBridge.token}`,
        });
        const obsDoc = (await obsWs.send("DOM.getDocument", { depth: 1 })) as { root?: { nodeId?: number } };
        assert(typeof obsDoc.root?.nodeId === "number", "Observer DOM.getDocument must succeed");

        for (const [method, params] of [
          ["Page.navigate", { url: `${ctx.cluster.primaryOrigin}/spa` }],
          ["Input.dispatchMouseEvent", { type: "mousePressed", x: 10, y: 10 }],
          ["Runtime.evaluate", { expression: "1+1" }],
          ["Network.setCookie", { name: "x", value: "1", domain: "127.0.0.1" }],
          ["Browser.setDownloadBehavior", { behavior: "allow", downloadPath: "/etc" }],
        ] as Array<[string, Record<string, unknown>]>) {
          const denied = await obsWs.sendRaw(method, params);
          assert(
            denied.error?.code === CDP_FORBIDDEN_ERROR_CODE,
            `Observer ${method} must be rejected with ${CDP_FORBIDDEN_ERROR_CODE}`,
          );
        }

        assert(
          ctx.browser.provider.revokeControlToken?.(session.lease.leaseId, obsBridge.tokenId) === true,
          "Revoking observer token must return true",
        );
        const obsClosed = await obsWs.closed;
        assert(
          obsClosed.code === 4001,
          `Expected observer WS close 4001 on revocation, got ${obsClosed.code}`,
        );
      },
    );

    if (ownerWs) {
      const ownerClosed = await ownerWs.closed;
      assert(ownerClosed.code === 4001, `Expected owner WS close 4001 on lease end, got ${ownerClosed.code}`);
    }

    return "json-discovery-ok ws-cdp-ok host-escape-blocked download-clamped observer-fenced revoke+end-close=4001";
  },
};
