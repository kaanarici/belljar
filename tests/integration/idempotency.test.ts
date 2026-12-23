// SPDX-License-Identifier: Apache-2.0
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { once } from "node:events";
import http from "node:http";
import type net from "node:net";
import { startDaemon } from "@belljar/daemon";
import { startRouter } from "@belljar/fleet";
import { createBrowser } from "@belljar/sdk";

const apiKey = "belljar_sk_idempotency_0123456789";
const token = "belljar_svc_idempotency_0123456789";
const local = { warmPoolSize: 1, maxConcurrent: 2 };

/** The same browser, driven from this process, through a daemon, or through a router in front of one. */
async function start(where: string) {
  if (where === "local") return { browser: createBrowser(local), stop: async () => {} };
  const daemon = startDaemon({
    nodeId: "n",
    apiKeys: [{ keyId: "k", principalId: "p", key: apiKey, allowAnyLoopback: true }],
    routerServiceTokens: [{ token, allowAnyLoopback: true }],
    capacityReaderKeys: [token],
    local,
  });
  const router = startRouter({
    nodes: [{ nodeId: "n", origin: daemon.origin }],
    apiKeys: [{ keyId: "k", principalId: "p", key: apiKey }],
    routeSecret: "a route secret of more than 32 bytes",
    intentsDb: ":memory:",
    capacityKey: token,
    nodeServiceToken: token,
  });
  await router.ready;
  const endpoint = where === "daemon" ? daemon.origin : router.origin;
  const stop = async () => {
    await router.close();
    await daemon.close();
  };
  return { browser: createBrowser({ endpoint, apiKey }), stop };
}

describe.each(["local", "daemon", "router"])("Idempotent act() and run() execution (%s)", (where) => {
  let server: http.Server;
  let origin: string;

  beforeAll(async () => {
    server = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(`<!doctype html>
        <html>
          <body>
            <input id="amount" type="text" value="" />
            <button id="pay-btn" type="button">Pay</button>
            <div id="count">0</div>
            <div id="last-amount"></div>
            <script>
              let count = 0;
              document.getElementById("pay-btn").addEventListener("click", () => {
                count += 1;
                document.getElementById("count").textContent = String(count);
                document.getElementById("last-amount").textContent = document.getElementById("amount").value;
              });
            </script>
          </body>
        </html>`);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const port = (server.address() as net.AddressInfo).port;
    origin = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  test("act() and run() deduplicate identical replays, deduplicate concurrent in-flight retries, and refuse payload conflicts", async () => {
    const { browser, stop } = await start(where);
    try {
      const session = await browser.open({
        egressPolicy: { allowLoopbackOrigins: [origin] },
      });
      try {
        await session.goto(`${origin}/`, { waitUntil: "load" });

        // 1. Single act() click with idempotencyKey -> clicks once
        const firstClick = await session.act(
          { op: "click", target: "#pay-btn" },
          { idempotencyKey: "pay-click-1", settle: false },
        );
        expect(firstClick.ok).toBe(true);
        expect(firstClick.effect).toBe("confirmed");
        expect(firstClick.idempotencyKey).toBe("pay-click-1");
        expect(firstClick.idempotentReplay).toBe(false);
        expect((await session.act({ op: "extract", selector: "#count" })).value).toBe("1");

        // 2. Re-sending identical payload (even reordered keys) replays prior receipt without double-clicking!
        const replayClick = await session.act(
          { target: "#pay-btn", op: "click" },
          { idempotencyKey: "pay-click-1", settle: false },
        );
        expect(replayClick.ok).toBe(true);
        expect(replayClick.idempotentReplay).toBe(true);
        expect(replayClick.actionId).toBe(firstClick.actionId);
        expect((await session.act({ op: "extract", selector: "#count" })).value).toBe("1");

        // 3. Re-sending same idempotencyKey with a DIFFERENT payload refuses deterministically!
        const conflictAct = await session.act(
          { op: "fill", target: "#amount", value: "999" },
          { idempotencyKey: "pay-click-1", settle: false, throwOnRefusal: false },
        );
        expect(conflictAct.ok).toBe(false);
        expect(conflictAct.outcome).toBe("action_failed");
        expect(conflictAct.effect).toBe("refused");
        expect(conflictAct.evidence.reason).toBe("idempotency_conflict");
        expect((await session.act({ op: "extract", selector: "#count" })).value).toBe("1");

        // 4. Concurrent in-flight retries with same idempotencyKey only dispatch ONCE!
        const [c1, c2] = await Promise.all([
          session.act(
            { op: "click", target: "#pay-btn" },
            { idempotencyKey: "pay-concurrent-1", settle: false },
          ),
          session.act(
            { op: "click", target: "#pay-btn" },
            { idempotencyKey: "pay-concurrent-1", settle: false },
          ),
        ]);
        expect(c1.ok).toBe(true);
        expect(c2.ok).toBe(true);
        expect(c1.actionId).toBe(c2.actionId);
        expect([c1.idempotentReplay, c2.idempotentReplay].sort()).toEqual([false, true]);
        expect((await session.act({ op: "extract", selector: "#count" })).value).toBe("2");

        // 5. Batch run() deduplicates identical batch replay and refuses conflicting batch payload!
        const batchSteps = [
          { op: "fill" as const, target: "#amount", value: "250" },
          { op: "click" as const, target: "#pay-btn" },
        ];
        const firstBatch = await session.run(batchSteps, {
          idempotencyKey: "batch-submit-1",
          settle: false,
        });
        expect(firstBatch.outcome).toBe("ok");
        expect(firstBatch.idempotentReplay).toBe(false);
        expect((await session.act({ op: "extract", selector: "#count" })).value).toBe("3");
        expect((await session.act({ op: "extract", selector: "#last-amount" })).value).toBe("250");

        const replayBatch = await session.run(
          [
            { value: "250", target: "#amount", op: "fill" },
            { target: "#pay-btn", op: "click" },
          ],
          { idempotencyKey: "batch-submit-1", settle: false },
        );
        expect(replayBatch.outcome).toBe("ok");
        expect(replayBatch.idempotentReplay).toBe(true);
        expect(replayBatch.actionId).toBe(firstBatch.actionId);
        expect((await session.act({ op: "extract", selector: "#count" })).value).toBe("3");

        const conflictBatch = await session.run(
          [
            { op: "fill", target: "#amount", value: "500" },
            { op: "click", target: "#pay-btn" },
          ],
          { idempotencyKey: "batch-submit-1", settle: false, throwOnRefusal: false },
        );
        expect(conflictBatch.outcome).toBe("action_failed");
        expect(conflictBatch.effect).toBe("refused");
        expect(conflictBatch.evidence?.reason).toBe("idempotency_conflict");
        expect((await session.act({ op: "extract", selector: "#count" })).value).toBe("3");
        expect((await session.act({ op: "extract", selector: "#last-amount" })).value).toBe("250");
      } finally {
        await session.close("completed");
      }
    } finally {
      await browser.close();
      await stop();
    }
  }, 60_000);
});
