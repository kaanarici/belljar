// SPDX-License-Identifier: Apache-2.0
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDaemon } from "@belljar/daemon";
import { createFleetRouterServer } from "@belljar/fleet";
import { createBrowser } from "@belljar/sdk";

describe("Caller-side sandboxed session.script() & speculative inline returnSnapshot diff push", () => {
  let siteServer: ReturnType<typeof Bun.serve>;
  let siteOrigin = "";
  let daemon: ReturnType<typeof startDaemon>;
  let router: ReturnType<typeof createFleetRouterServer>;
  let workDir = "";
  const apiKey = "belljar_sk_script_diff";
  const capKey = "belljar_cap_script_diff";

  beforeAll(async () => {
    workDir = mkdtempSync(join(tmpdir(), "belljar-script-diff-"));
    siteServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/app") {
          return new Response(
            `<!doctype html>
            <html>
              <head><title>Sandbox & Diff Demo</title></head>
              <body>
                <div id="modal" role="dialog">
                  <p>Welcome Banner</p>
                  <button id="dismiss-btn">Dismiss Modal</button>
                </div>
                <main>
                  <h1>Catalog</h1>
                  <input id="filter-input" aria-label="Filter items" placeholder="Filter..." />
                  <button id="load-more">Load More</button>
                  <ul id="items">
                    <li>Alpha</li>
                    <li>Beta</li>
                  </ul>
                  <p id="status">count=2</p>
                </main>
                <script>
                  let page = 1;
                  document.getElementById("dismiss-btn").addEventListener("click", () => {
                    document.getElementById("modal").remove();
                  });
                  document.getElementById("load-more").addEventListener("click", () => {
                    page += 1;
                    const ul = document.getElementById("items");
                    const li = document.createElement("li");
                    li.textContent = "Item-" + page;
                    ul.appendChild(li);
                    document.getElementById("status").textContent = "count=" + ul.children.length;
                    if (page >= 3) {
                      document.getElementById("load-more").setAttribute("disabled", "true");
                    }
                  });
                </script>
              </body>
            </html>`,
            { headers: { "content-type": "text/html; charset=utf-8" } },
          );
        }
        return new Response("not found", { status: 404 });
      },
    });
    siteOrigin = `http://127.0.0.1:${siteServer.port}`;

    daemon = startDaemon({
      nodeId: "node-script-diff",
      hostname: "127.0.0.1",
      port: 0,
      localProviderOptions: { warmPoolSize: 0, maxConcurrent: 4 },
      apiKeys: [
        {
          keyId: "k-script-diff",
          key: apiKey,
          principalId: "tenant-script-diff",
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
      nodes: [{ nodeId: "node-script-diff", origin: daemon.origin, capacityKey: capKey }],
      apiKeyPrincipals: [{ key: apiKey, principalId: "tenant-script-diff", keyId: "k-script-diff" }],
    });
    await router.router.pool.pollAllNow();
  });

  afterAll(async () => {
    await router.close();
    await daemon.close();
    siteServer.stop(true);
    if (workDir) rmSync(workDir, { recursive: true, force: true });
  });

  test("session.script() runs caller-side multi-step loop over FleetRouter with zero /script daemon calls and rejects sandbox escapes", async () => {
    let scriptHttpCount = 0;
    let opsHttpCount = 0;
    const countingFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (u.includes("/script")) scriptHttpCount += 1;
      if (u.includes("/ops")) opsHttpCount += 1;
      return fetch(input, init);
    }) as typeof globalThis.fetch;

    const browser = createBrowser({
      endpoint: router.origin,
      apiKey,
      fetch: countingFetch,
    });

    try {
      const session = await browser.open({
        allow: [siteOrigin],
        ttlMs: 30_000,
      });

      try {
        // 1. Multi-step conditional loop runs caller-side through SDK without invoking any remote /script daemon route
        scriptHttpCount = 0;
        opsHttpCount = 0;
        const loopRes = await session.script<{ items: string[]; status: string; dismissed: boolean }>(
          `
          await page.goto(${JSON.stringify(`${siteOrigin}/app`)}, { waitUntil: "load" });
          let snap = await page.snapshot({ diff: false });
          let dismissed = false;
          const dismissBtn = snap.find({ role: "button", name: "Dismiss Modal" });
          if (dismissBtn) {
            await page.click(dismissBtn.ref);
            dismissed = true;
            log("dismissed modal");
          }
          for (let i = 0; i < 4; i++) {
            snap = await page.snapshot({ diff: false });
            const loadBtn = snap.find({ role: "button", name: "Load More" });
            if (!loadBtn || loadBtn.disabled) break;
            await page.click(loadBtn.ref);
            log("clicked load more", i + 1);
          }
          const items = await page.extract({ selector: "#items li", all: true });
          const status = await page.extract("#status");
          return { items, status, dismissed };
        `,
        );
        expect(scriptHttpCount).toBe(0);
        expect(opsHttpCount).toBeGreaterThanOrEqual(7);
        expect(loopRes.ok).toBe(true);
        expect(loopRes.value).toEqual({
          items: ["Alpha", "Beta", "Item-2", "Item-3"],
          status: "count=4",
          dismissed: true,
        });
        expect(loopRes.logs).toEqual(["dismissed modal", "clicked load more 1", "clicked load more 2"]);
        expect(loopRes.opsExecuted).toBeGreaterThanOrEqual(7);

        // 2. Sandbox escape attempts MUST ALL be rejected!
        const escapeProbes: Array<{ name: string; code: string }> = [
          {
            name: "this.constructor.constructor",
            code: `return this.constructor.constructor("return process")();`,
          },
          {
            name: "globalThis.constructor.constructor",
            code: `return globalThis.constructor.constructor("return process")();`,
          },
          {
            name: "page.goto.constructor.constructor",
            code: `return page.goto.constructor.constructor("return process")();`,
          },
          {
            name: "log.constructor.constructor",
            code: `return log.constructor.constructor("return process")();`,
          },
          {
            name: "snapshot.constructor.constructor",
            code: `const s = await page.snapshot(); return s.constructor.constructor("return process")();`,
          },
          {
            name: "dynamic import",
            code: `const fs = await import("node:fs"); return fs.readdirSync("/");`,
          },
          {
            name: "fetch unavailable",
            code: `return await fetch("http://127.0.0.1");`,
          },
        ];

        for (const probe of escapeProbes) {
          const res = await session.script(probe.code, { timeoutMs: 2_000 });
          expect(res.ok, `Expected escape probe "${probe.name}" to fail`).toBe(false);
          expect(res.errorCode, `Expected sandbox_violation for "${probe.name}", got ${res.error}`).toBe(
            "sandbox_violation",
          );
        }

        // Verify host globals are strictly undefined
        const globalsCheck = await session.script<Record<string, string>>(`
          return {
            process: typeof globalThis.process,
            Bun: typeof globalThis.Bun,
            require: typeof globalThis.require,
            fetch: typeof globalThis.fetch,
            fs: typeof globalThis.fs,
            pageFrozen: String(Object.isFrozen(page)),
          };
        `);
        expect(globalsCheck.ok).toBe(true);
        expect(globalsCheck.value).toEqual({
          process: "undefined",
          Bun: "undefined",
          require: "undefined",
          fetch: "undefined",
          fs: "undefined",
          pageFrozen: "true",
        });

        // 3. Op-limit overflow cap
        const opLimitRes = await session.script(
          `
          for (let i = 0; i < 5; i++) {
            await page.sleep(1);
          }
          return "unreachable";
        `,
          { maxOps: 3 },
        );
        expect(opLimitRes.ok).toBe(false);
        expect(opLimitRes.errorCode).toBe("max_ops_exceeded");
        expect(opLimitRes.opsExecuted).toBe(3);

        // 4. Synchronous CPU spin timeout
        const syncTimeoutRes = await session.script(`while (true) {}`, { timeoutMs: 80 });
        expect(syncTimeoutRes.ok).toBe(false);
        expect(syncTimeoutRes.errorCode).toBe("timeout");

        // 5. Async sleep timeout
        const asyncTimeoutRes = await session.script(`await page.sleep(2000); return "late";`, {
          timeoutMs: 80,
        });
        expect(asyncTimeoutRes.ok).toBe(false);
        expect(asyncTimeoutRes.errorCode).toBe("timeout");

        // 6. Result byte cap (256 KiB)
        const bigRes = await session.script(`return "A".repeat(300_000);`, { timeoutMs: 2_000 });
        expect(bigRes.ok).toBe(false);
        expect(bigRes.errorCode).toBe("result_too_large");

        // 7. Remote /script endpoint MUST return 404 on the FleetRouter
        const routerScriptRes = await fetch(
          `${router.origin}/v1/leases/${encodeURIComponent(session.lease.leaseId)}/script`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${apiKey}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ code: "return 1;" }),
          },
        );
        expect(routerScriptRes.status).toBe(404);
      } finally {
        await session.close("completed");
      }
    } finally {
      await browser.close();
    }
  });

  test("returnSnapshot: 'diff' on act() and run() pushes post-settle Myers diff inline in 1 single HTTP exchange", async () => {
    let opsHttpCount = 0;
    const countingFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (u.includes("/ops")) opsHttpCount += 1;
      return fetch(input, init);
    }) as typeof globalThis.fetch;

    const browser = createBrowser({
      endpoint: daemon.origin,
      apiKey,
      fetch: countingFetch,
    });

    try {
      const session = await browser.open({
        allow: [siteOrigin],
        ttlMs: 30_000,
      });

      try {
        await session.goto(`${siteOrigin}/app`, { waitUntil: "load" });
        const baseline = await session.snapshot({ diff: false });
        const dismissBtn = baseline.find({ role: "button", name: "Dismiss Modal" });
        expect(dismissBtn).toBeDefined();

        // Single act() with returnSnapshot: "diff" -> 1 HTTP /ops call total (zero follow-up snapshot() RTT!)
        opsHttpCount = 0;
        const actReceipt = await session.act(
          { op: "click", target: dismissBtn!.ref },
          { snapshotId: baseline.snapshotId, returnSnapshot: "diff" },
        );
        expect(opsHttpCount).toBe(1);
        expect(actReceipt.ok).toBe(true);
        expect(actReceipt.snapshot).toBeDefined();
        expect(actReceipt.snapshot!.diffMode).toBe("diff");
        expect(actReceipt.snapshot!.snapshotId).toBeGreaterThan(baseline.snapshotId);
        expect(session.latestSnapshotId).toBe(actReceipt.snapshot!.snapshotId);
        expect(actReceipt.snapshot!.tree).toContain("-");
        // Verify snapshot helpers were re-attached over remote wire!
        const loadMore = actReceipt.snapshot!.find({ role: "button", name: "Load More" });
        expect(loadMore).toBeDefined();

        // Single run() with returnSnapshot: "diff" -> 1 HTTP /ops call total!
        opsHttpCount = 0;
        const batchReceipt = await session.run(
          [
            { op: "fill", target: "#filter-input", value: "alpha" },
            { op: "click", target: loadMore!.ref },
          ],
          { snapshotId: actReceipt.snapshot!.snapshotId, returnSnapshot: "diff" },
        );
        expect(opsHttpCount).toBe(1);
        expect(batchReceipt.ok).toBe(true);
        expect(batchReceipt.snapshot).toBeDefined();
        expect(batchReceipt.snapshot!.diffMode).toBe("diff");
        expect(batchReceipt.snapshot!.snapshotId).toBeGreaterThan(actReceipt.snapshot!.snapshotId);
        expect(batchReceipt.snapshot!.tree).toContain("+");
        expect(typeof batchReceipt.snapshot!.find).toBe("function");
      } finally {
        await session.close("completed");
      }
    } finally {
      await browser.close();
    }
  });
});
