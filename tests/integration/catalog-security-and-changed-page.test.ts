// SPDX-License-Identifier: Apache-2.0
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AccessAuditLog,
  type AccessAuditRecord,
  CATALOG_VERSION,
  CATALOG_VERSION_HEADER,
  formatGenerationEtag,
} from "@belljar/contracts";
import { startDaemon } from "@belljar/daemon";
import { createFleetRouterServer } from "@belljar/fleet";
import { createBrowser } from "@belljar/sdk";

function startHttpServer(
  handler: (pathname: string) => { status?: number; contentType?: string; body: string },
) {
  return new Promise<{ server: Server; origin: string }>((resolveReady, reject) => {
    const server = createServer((req, res) => {
      const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      const reply = handler(path);
      res.writeHead(reply.status ?? 200, { "content-type": reply.contentType ?? "text/html; charset=utf-8" });
      res.end(reply.body);
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolveReady({ server, origin: `http://127.0.0.1:${addr.port}` });
    });
  });
}

describe("I06 access_matrix & I09 changed_page: daemon + FleetRouter + real Chrome", () => {
  let workDir: string;
  let mainSite: { server: Server; origin: string };
  let frameSite: { server: Server; origin: string };
  let daemon: ReturnType<typeof startDaemon>;
  let router: ReturnType<typeof createFleetRouterServer>;
  let daemonRecords: AccessAuditRecord[] = [];
  let routerRecords: AccessAuditRecord[] = [];
  let daemonAudit: AccessAuditLog;
  let routerAudit: AccessAuditLog;
  let keyA = "";
  let keyB = "";
  let revokedKey = "";
  let routerKeyA = "";
  let routerKeyB = "";

  beforeAll(async () => {
    workDir = mkdtempSync(join(tmpdir(), "belljar-i06-i09-"));
    frameSite = await startHttpServer((path) => {
      if (path === "/held-iframe") {
        return {
          body: `<!doctype html><html><head><title>Cross Origin Frame</title></head><body>
            <a href="/xframe/target">Cross Frame Link</a>
            <button id="xbtn" onclick="this.textContent='Frame Clicked'">Frame Button</button>
          </body></html>`,
        };
      }
      return { body: "<!doctype html><html><body>frame ok</body></html>" };
    });

    const rows2500 = Array.from({ length: 2500 }, (_, i) => {
      const num = String(i + 1).padStart(4, "0");
      return `<a href="/catalog/item-${num}">Row ${num}</a>`;
    }).join("\n");

    mainSite = await startHttpServer((path) => {
      if (path === "/rows-2500") {
        return {
          body: `<!doctype html><html><head><title>2500 Rows</title></head><body>
            <main>${rows2500}</main>
            <iframe title="Held Cross Frame" src="${frameSite.origin}/held-iframe" width="260" height="90"></iframe>
          </body></html>`,
        };
      }
      if (path === "/changed-targets") {
        return {
          body: `<!doctype html><html><head><title>Changed Targets</title></head><body data-hits="0">
            <main>
              <div id="replace-box"><button id="btn-replace" onclick="document.body.dataset.hits=String(Number(document.body.dataset.hits)+1)">Replace Me</button></div>
              <div id="rerender-box"><button id="btn-rerender" onclick="document.body.dataset.hits=String(Number(document.body.dataset.hits)+1)">Rerender Me</button></div>
              <button id="btn-disable" onclick="document.body.dataset.hits=String(Number(document.body.dataset.hits)+1)">Disable Me</button>
              <div id="lookalike-box"><button id="btn-lookalike" onclick="document.body.dataset.hits=String(Number(document.body.dataset.hits)+1)">Submit Order</button></div>
              <button id="btn-noop" onclick="fetch('/noop-200')">Noop Fetch</button>
              <a id="nav-link" href="/after-nav">Go Next</a>
              <button id="after-nav-victim" onclick="document.body.dataset.hits=String(Number(document.body.dataset.hits)+1)">Victim After Nav</button>
              <iframe id="dyn-frame" title="Dynamic Frame" src="${frameSite.origin}/held-iframe" width="260" height="90"></iframe>
            </main>
          </body></html>`,
        };
      }
      if (path === "/after-nav") {
        return {
          body: "<!doctype html><html><head><title>After Nav</title></head><body><h1>Navigated</h1></body></html>",
        };
      }
      if (path === "/noop-200") {
        return {
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ ok: false, noop: true }),
        };
      }
      return { body: "<!doctype html><html><body>ok</body></html>" };
    });

    daemonAudit = new AccessAuditLog({
      nodeId: "daemon-1",
      sink: (rec) => daemonRecords.push(rec),
    });
    routerAudit = new AccessAuditLog({
      nodeId: "router-1",
      sink: (rec) => routerRecords.push(rec),
    });

    keyA = "bj_i06_tenant_a_key_123456";
    keyB = "bj_i06_tenant_b_key_654321";
    revokedKey = "bj_i06_revoked_key_999999";
    routerKeyA = "bj_router_tenant_a_secret_123456";
    routerKeyB = "bj_router_tenant_b_secret_654321";
    const capKey = "bj_i06_cap_key_123456";

    daemon = startDaemon({
      nodeId: "i06-node-1",
      hostname: "127.0.0.1",
      port: 0,
      journalDbPath: join(workDir, "d1.sqlite"),
      localProviderOptions: { warmPoolSize: 0, maxConcurrent: 4 },
      apiKeys: [
        { keyId: "key-a", key: keyA, principalId: "tenant-a", allowAnyLoopback: true },
        { keyId: "key-b", key: keyB, principalId: "tenant-b", allowAnyLoopback: true },
        { keyId: "key-revoked", key: revokedKey, principalId: "tenant-revoked", allowAnyLoopback: true },
        { keyId: "r-key-a", key: routerKeyA, principalId: "tenant-a", allowAnyLoopback: true },
        { keyId: "r-key-b", key: routerKeyB, principalId: "tenant-b", allowAnyLoopback: true },
      ],
      capacityReaderKeys: [capKey],
      auditLog: daemonAudit,
    });
    daemon.auth.revokeApiKey("key-revoked");

    router = createFleetRouterServer({
      hostname: "127.0.0.1",
      port: 0,
      intentsDbPath: ":memory:",
      pollIntervalMs: 60_000,
      auditLog: routerAudit,
      keyring: {
        activeKid: "rk1",
        keys: { rk1: createHash("sha256").update("i06-route-secret").digest("hex") },
      },
      authTokens: [
        { key: routerKeyA, principalId: "tenant-a" },
        { key: routerKeyB, principalId: "tenant-b" },
      ],
      nodes: [{ nodeId: "i06-node-1", origin: daemon.origin, capacityKey: capKey }],
    });
    await router.router.pool.pollAllNow();
  }, 60_000);

  afterAll(async () => {
    await router?.close().catch(() => undefined);
    await daemon?.close().catch(() => undefined);
    mainSite?.server.close();
    frameSite?.server.close();
    if (workDir) rmSync(workDir, { recursive: true, force: true });
  }, 30_000);

  test("I06 access_matrix: foreign ids, revoked/expired principals, read-only writes, anon WS upgrade, disallowed origin, and 10,000 anon flood", async () => {
    daemonRecords = [];
    routerRecords = [];
    const browserA = createBrowser({ endpoint: daemon.origin, apiKey: keyA });
    const browserRouterA = createBrowser({ endpoint: router.origin, apiKey: routerKeyA });
    try {
      const sA = await browserA.open({ allow: [mainSite.origin], ttlMs: 60_000 });
      const sRouterA = await browserRouterA.open({ allow: [mainSite.origin], ttlMs: 60_000 });
      try {
        await sA.goto(`${mainSite.origin}/changed-targets`);
        await sRouterA.goto(`${mainSite.origin}/changed-targets`);

        // 1. Foreign lease ID on daemon and router -> denied, zero grants
        const foreignDaemon = await fetch(`${daemon.origin}/v1/leases/${sA.lease.leaseId}`, {
          headers: { authorization: `Bearer ${keyB}` },
        });
        expect([403, 404]).toContain(foreignDaemon.status);

        const foreignRouter = await fetch(
          `${router.origin}/v1/leases/${encodeURIComponent(sRouterA.lease.leaseId)}`,
          {
            headers: { authorization: `Bearer ${routerKeyB}` },
          },
        );
        expect([403, 404]).toContain(foreignRouter.status);

        // 2. Revoked API key -> 401 + authenticated denial audit
        const revokedRes = await fetch(`${daemon.origin}/v1/leases/${sA.lease.leaseId}`, {
          headers: { authorization: `Bearer ${revokedKey}` },
        });
        expect(revokedRes.status).toBe(401);

        // 3. Read-only grant: write refused (403), snapshot and watch SUCCEED (positive control)
        const readGrant = daemon.auth.issueGrant({
          leaseId: sA.lease.leaseId,
          generation: sA.lease.generation,
          principalId: "tenant-a",
          scope: "session",
          capability: "read",
          expiresAtMs: Date.now() + 30_000,
          creatorKeyId: "key-a",
          creatorKeyVersion: 1,
        });
        const roWrite = await fetch(`${daemon.origin}/v1/leases/${sA.lease.leaseId}/ops`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${readGrant.token}`,
            "content-type": "application/json",
            "if-match": formatGenerationEtag(sA.lease.generation),
            [CATALOG_VERSION_HEADER]: CATALOG_VERSION,
          },
          body: JSON.stringify({ op: "goto", args: { url: `${mainSite.origin}/after-nav` } }),
        });
        expect(roWrite.status).toBe(403);

        const roSnap = await fetch(`${daemon.origin}/v1/leases/${sA.lease.leaseId}/ops`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${readGrant.token}`,
            "content-type": "application/json",
            "if-match": formatGenerationEtag(sA.lease.generation),
            [CATALOG_VERSION_HEADER]: CATALOG_VERSION,
          },
          body: JSON.stringify({ op: "snapshot", args: { interactive: true } }),
        });
        expect(roSnap.status).toBe(200);

        const roWatch = await fetch(`${daemon.origin}/v1/leases/${sA.lease.leaseId}/ops`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${readGrant.token}`,
            "content-type": "application/json",
            "if-match": formatGenerationEtag(sA.lease.generation),
            [CATALOG_VERSION_HEADER]: CATALOG_VERSION,
          },
          body: JSON.stringify({ op: "watch", args: { after: 0, waitMs: 0 } }),
        });
        expect(roWatch.status).toBe(200);

        // 4. Revoked grant + expired grant -> 403/401 + authenticated denial audit
        daemon.auth.revokeGrant(sA.lease.leaseId, readGrant.grantId);
        const revokedGrantRes = await fetch(`${daemon.origin}/v1/leases/${sA.lease.leaseId}/ops`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${readGrant.token}`,
            "content-type": "application/json",
            "if-match": formatGenerationEtag(sA.lease.generation),
            [CATALOG_VERSION_HEADER]: CATALOG_VERSION,
          },
          body: JSON.stringify({ op: "snapshot", args: {} }),
        });
        expect([401, 403]).toContain(revokedGrantRes.status);

        const expiredGrant = daemon.auth.issueGrant({
          leaseId: sA.lease.leaseId,
          generation: sA.lease.generation,
          principalId: "tenant-a",
          scope: "session",
          capability: "read",
          expiresAtMs: Date.now() + 1,
          creatorKeyId: "key-a",
          creatorKeyVersion: 1,
        });
        await Bun.sleep(15);
        const expiredRes = await fetch(`${daemon.origin}/v1/leases/${sA.lease.leaseId}/ops`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${expiredGrant.token}`,
            "content-type": "application/json",
            "if-match": formatGenerationEtag(sA.lease.generation),
            [CATALOG_VERSION_HEADER]: CATALOG_VERSION,
          },
          body: JSON.stringify({ op: "snapshot", args: {} }),
        });
        expect([401, 403, 410]).toContain(expiredRes.status);

        // 5. Anonymous CDP WebSocket upgrade rejected
        const anonWs = await fetch(`${daemon.origin}/v1/leases/${sA.lease.leaseId}/cdp/ws`, {
          headers: { upgrade: "websocket", connection: "Upgrade" },
        });
        expect([401, 403]).toContain(anonWs.status);

        // 6. Disallowed Origin rejected with 403 on both daemon and router
        const badOriginDaemon = await fetch(`${daemon.origin}/v1/leases/${sA.lease.leaseId}/ops`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${keyA}`,
            origin: "https://evil.example",
            "content-type": "application/json",
            "if-match": formatGenerationEtag(sA.lease.generation),
            [CATALOG_VERSION_HEADER]: CATALOG_VERSION,
          },
          body: JSON.stringify({ op: "snapshot", args: {} }),
        });
        expect(badOriginDaemon.status).toBe(403);

        const badOriginRouter = await fetch(
          `${router.origin}/v1/leases/${encodeURIComponent(sRouterA.lease.leaseId)}/ops`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${routerKeyA}`,
              origin: "https://evil.example",
              "content-type": "application/json",
              "if-match": formatGenerationEtag(sRouterA.lease.generation),
              [CATALOG_VERSION_HEADER]: CATALOG_VERSION,
            },
            body: JSON.stringify({ op: "snapshot", args: {} }),
          },
        );
        expect(badOriginRouter.status).toBe(403);

        // Verify 1 authenticated denial audit record per authenticated denial on daemon
        const authDenials = daemonRecords.filter((r) => r.kind === "auth_deny");
        expect(authDenials.length).toBeGreaterThanOrEqual(5);

        // 7. Flood 10,000 real anonymous HTTP denials across random lease IDs inside one aligned 10s bucket
        // Wait for fresh start of an aligned 10s bucket so all 10,000 requests land inside a single bucket
        const remMs = 10_000 - (Date.now() % 10_000);
        if (remMs < 5_000) await Bun.sleep(remMs + 20);
        daemonAudit.flush(Date.now(), true);
        const recordsBeforeFlood = daemonRecords.length;
        const BATCH = 100;
        const TOTAL_FLOOD = 10_000;
        for (let start = 0; start < TOTAL_FLOOD; start += BATCH) {
          await Promise.all(
            Array.from({ length: BATCH }, (_, j) => {
              const idx = start + j;
              const mode = idx % 3;
              const url = `${daemon.origin}/v1/leases/anon-rand-${idx}/ops`;
              const headers: Record<string, string> =
                mode === 0
                  ? {}
                  : mode === 1
                    ? { authorization: `Bearer bj_bad_random_${idx}` }
                    : { origin: "https://evil.example" };
              return fetch(url, { method: "POST", headers, body: "{}" }).then((r) => r.text());
            }),
          );
        }
        // Zero per-request appends during the aligned 10s bucket
        expect(daemonRecords.length).toBe(recordsBeforeFlood);
        // Flush aligned 10s bucket -> exactly 1 aggregate write with exact reason totals
        expect(daemonAudit.flush(Date.now(), true)).toBe(true);
        expect(daemonRecords.length).toBe(recordsBeforeFlood + 1);
        const bucket = daemonRecords[daemonRecords.length - 1];
        expect(bucket?.kind).toBe("anon_deny_bucket");
        if (bucket?.kind === "anon_deny_bucket") {
          expect(bucket.total).toBe(TOTAL_FLOOD);
          expect(
            (bucket.reasons.missing_credentials ?? 0) +
              (bucket.reasons.invalid_token ?? 0) +
              (bucket.reasons.invalid_origin ?? 0),
          ).toBe(TOTAL_FLOOD);
        }

        // Zero credentials in discovery, logs, or exports
        const discoveryText = await (await fetch(`${daemon.origin}/v1/version`)).text();
        const auditDump = JSON.stringify([...daemonRecords, ...routerRecords]);
        for (const secret of [
          keyA,
          keyB,
          revokedKey,
          readGrant.token,
          expiredGrant.token,
          routerKeyA,
          routerKeyB,
        ]) {
          expect(discoveryText).not.toContain(secret);
          expect(auditDump).not.toContain(secret);
        }
      } finally {
        await sA.close();
        await sRouterA.close();
      }
    } finally {
      await browserA.close();
      await browserRouterA.close();
    }
  }, 60_000);

  test("I09 changed_page: 2,500/2,500 exact rows and hrefs with provenance, held-out cross-origin iframe, mutation refusals, and 200 no-op", async () => {
    const browser = createBrowser({ warmPoolSize: 0, maxConcurrent: 2 });
    try {
      const session = await browser.open({ allow: [mainSite.origin, frameSite.origin], ttlMs: 90_000 });
      try {
        // 1. 2,500/2,500 exact rows and hrefs + held-out cross-origin iframe + provenance
        await session.goto(`${mainSite.origin}/rows-2500`);
        const bigSnap = await session.snapshot({ maxNodes: 6_000, includeProvenance: true });
        const linkNodes = Object.values(bigSnap.nodes).filter((n) => n.href?.startsWith("/catalog/item-"));
        expect(linkNodes.length).toBe(2_500);
        for (let i = 0; i < 2_500; i++) {
          const num = String(i + 1).padStart(4, "0");
          const node = linkNodes[i];
          expect(node?.name).toBe(`Row ${num}`);
          expect(node?.href).toBe(`/catalog/item-${num}`);
        }
        const frameLink = Object.values(bigSnap.nodes).find((n) => n.href === "/xframe/target");
        expect(frameLink).toBeDefined();
        expect(frameLink?.name).toBe("Cross Frame Link");
        expect(frameLink?.framePath && frameLink.framePath.length > 0).toBe(true);
        expect(bigSnap.provenance?.origin).toBe(mainSite.origin);
        expect(bigSnap.provenance?.linkCount).toBe(2_501);
        expect(bigSnap.provenance?.frameCount).toBeGreaterThanOrEqual(1);

        // 2. Target replacement, rerender, disable, lookalike, frame change, tab change, mid-queue nav, 200 no-op
        await session.goto(`${mainSite.origin}/changed-targets`);
        const s0 = await session.snapshot({ interactive: true });
        const refByName = (name: string) => {
          const found = Object.values(s0.nodes).find((n) => n.name === name)?.ref;
          expect(found).toBeDefined();
          return found as string;
        };

        const refReplace = refByName("Replace Me");
        const refRerender = refByName("Rerender Me");
        const refDisable = refByName("Disable Me");
        const refLookalike = refByName("Submit Order");
        const refNoop = refByName("Noop Fetch");
        const refNav = refByName("Go Next");
        const refVictim = refByName("Victim After Nav");
        const refFrameBtn = refByName("Frame Button");

        // Mutate page: replace button with different label, rerender into detached box, disable button, add duplicate lookalike
        await session.act({
          op: "eval",
          fn: `() => {
              const r = document.getElementById('btn-replace');
              const repl = document.createElement('button');
              repl.id = 'btn-replace-new';
              repl.textContent = 'Replaced Target';
              repl.onclick = () => { document.body.dataset.hits = String(Number(document.body.dataset.hits) + 1); };
              r.replaceWith(repl);

              const box = document.getElementById('rerender-box');
              box.innerHTML = '<div data-rerendered="1"><span>gone</span></div>';

              document.getElementById('btn-disable').disabled = true;

              const lb = document.getElementById('lookalike-box');
              lb.innerHTML = '<button onclick="document.body.dataset.hits=String(Number(document.body.dataset.hits)+1)">Submit Order</button><button onclick="document.body.dataset.hits=String(Number(document.body.dataset.hits)+1)">Submit Order</button>';

              const f = document.getElementById('dyn-frame');
              f.remove();
            }`,
        });

        const rReplace = await session.act({ op: "click", target: refReplace }, { throwOnRefusal: false });
        expect(rReplace.effect).toBe("refused");

        const rRerender = await session.act({ op: "click", target: refRerender }, { throwOnRefusal: false });
        expect(rRerender.effect).toBe("refused");

        const rDisable = await session.act({ op: "click", target: refDisable }, { throwOnRefusal: false });
        expect(rDisable.effect).toBe("refused");

        const rLookalike = await session.act(
          { op: "click", target: refLookalike },
          { throwOnRefusal: false },
        );
        expect(rLookalike.effect).toBe("refused");

        const rFrameGone = await session.act({ op: "click", target: refFrameBtn }, { throwOnRefusal: false });
        expect(rFrameGone.effect).toBe("refused");

        // 200 no-op never confirms when an outcome is expected
        const rNoop = await session.act(
          { op: "click", target: refNoop, expect: { textContains: "Saved" } },
          { throwOnRefusal: false, settleMaxMs: 400 },
        );
        expect(rNoop.effect).not.toBe("confirmed");
        expect(rNoop.ok).toBe(false);

        // Tab switch invalidates previous tab ref
        const tab = await session.newTab(`${mainSite.origin}/after-nav`);
        const rWrongTab = await session.act({ op: "click", target: refNav }, { throwOnRefusal: false });
        expect(rWrongTab.effect).toBe("refused");
        await session.closeTab(tab.targetId);

        // Verify zero refused targets ever received input BEFORE navigating away
        const hits = await session.act({ op: "eval", fn: "() => Number(document.body.dataset.hits)" });
        expect(hits.value).toBe(0);

        // Mid-queue navigation: step 1 navigates, step 2 targets pre-nav ref -> refused before input
        const batch = await session.run(
          [
            { op: "click", target: refNav },
            { op: "click", target: refVictim },
          ],
          { throwOnRefusal: false },
        );
        expect(batch.ok).toBe(false);
        expect(batch.steps[1]?.effect).toBe("refused");
      } finally {
        await session.close();
      }
    } finally {
      await browser.close();
    }
  }, 90_000);
});
