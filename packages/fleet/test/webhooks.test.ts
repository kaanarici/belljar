// SPDX-License-Identifier: Apache-2.0
import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  type CreateReply,
  type RegisteredWebhook,
  verifyWebhookSignature,
  type WebhookPayload,
} from "@belljar/contracts";
import { createFleetRouterServer } from "../src/router.ts";

function nodeFixture() {
  let bootId = "first";
  const leases = new Map<string, { leaseId: string; deadlineMs: number; key: string }>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (path.endsWith("/capacity"))
        return Response.json({
          nodeId: "node",
          bootId,
          sampledAtMs: Date.now(),
          state: "accepting",
          engineDigest: "test",
          isolation: "process_single_use",
          renderModes: ["headless-new"],
          warmSlots: 0,
          activeSlots: 0,
          maxActiveSlots: 8,
          freeMemoryMiB: 8000,
          freeCores: 4,
          coldCost: { memoryMiB: 500, cores: 1 },
          warmPromotionCost: { memoryMiB: 500, cores: 1 },
        });
      const key = req.headers.get("authorization") ?? "";
      if (path === "/v1/leases" && req.method === "POST") {
        const requestId = req.headers.get("idempotency-key") ?? "";
        const lease = leases.get(requestId) ?? { leaseId: randomUUID(), deadlineMs: Date.now() + 60000, key };
        leases.set(requestId, lease);
        const { leaseId, deadlineMs } = lease;
        return Response.json(
          {
            bootId,
            handle: leaseId,
            acquired: {
              ok: true,
              requestId,
              leaseId,
              generation: 1,
              principalId: "owner",
              state: "pending",
              acquiredAtMs: Date.now(),
              deadlineMs,
            },
            status: { leaseId, generation: 1, state: "pending", deadlineMs },
          },
          { status: 201 },
        );
      }
      const lease = Array.from(leases.values()).find(
        (l) => path === `/v1/leases/${l.leaseId}` && key === l.key,
      );
      if (!lease) return Response.json({ error: { code: "not_found" } }, { status: 404 });
      return Response.json({ ok: true, leaseId: lease.leaseId, reaping: false });
    },
  });
  return {
    server,
    reboot() {
      bootId = "next";
      leases.clear();
    },
  };
}

test("Fleet sends signed router handles only for the placing tenant, once across retries and boot loss", async () => {
  const a = randomUUID(),
    b = randomUUID();
  const node = nodeFixture();
  const hits: { raw: string; signature: string | null; payload: WebhookPayload }[] = [];
  const sink = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const raw = await req.text();
      hits.push({ raw, signature: req.headers.get("x-belljar-signature-256"), payload: JSON.parse(raw) });
      return new Response(null, { status: 204 });
    },
  });
  const fleet = createFleetRouterServer({
    nodes: [{ nodeId: "node", origin: node.server.url.origin, capacityKey: "fixture" }],
    authTokens: [
      { key: a, principalId: "owner" },
      { key: b, principalId: "other" },
    ],
    intentsDbPath: ":memory:",
    routeSecret: randomUUID(),
    allowLoopbackWebhooks: true,
  });
  const call = (path: string, method = "GET", key: string = a, body?: unknown, idem = "first") =>
    fetch(`${fleet.origin}/v1/${path}`, {
      method,
      headers: {
        authorization: `Bearer ${key}`,
        "idempotency-key": idem,
        "content-type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const create = async (idem: string) => {
    const res = await call("leases", "POST", a, { ttlMs: 60000 }, idem);
    expect(res.status).toBe(201);
    return ((await res.json()) as CreateReply).handle;
  };
  try {
    await fleet.router.pool.pollAllNow();
    const reg = await call("webhooks", "POST", a, {
      url: sink.url.href,
      events: ["lease.created", "lease.ended", "lease.lost"],
    });
    expect(reg.status).toBe(201);
    const { webhook, secret } = (await reg.json()) as RegisteredWebhook;
    expect(await (await call("webhooks")).json()).toEqual({ webhooks: [webhook] });
    expect(await (await call("webhooks", "GET", b)).json()).toEqual({ webhooks: [] });
    const path = `webhooks/${webhook.id}`;
    expect((await call(path, "DELETE", b)).status).toBe(404);
    const first = await create("lease1");
    expect(await create("lease1")).toBe(first);
    expect((await call(`leases/${first}`, "DELETE", b)).status).toBe(404);
    expect((await call(`leases/${first}`, "DELETE")).status).toBe(200);
    expect((await call(`leases/${first}`, "DELETE")).status).toBe(200);
    const second = await create("lease2");
    node.reboot();
    await fleet.router.pool.pollAllNow();
    expect((await call(`leases/${second}`)).status).toBe(410);
    const deadline = Date.now() + 1500;
    while ((hits.length < 4 || fleet.router.webhooks.outstanding) && Date.now() < deadline)
      await Bun.sleep(5);
    expect(hits).toHaveLength(4);
    for (const { raw, signature, payload } of hits) {
      expect(verifyWebhookSignature(raw, signature, secret)).toBe(true);
      expect([first, second]).toContain(payload.leaseId);
      expect(raw).not.toContain(fleet.router.owner(payload.leaseId)?.leaseId ?? "");
    }
    const events = (handle: string) =>
      hits
        .filter((h) => h.payload.leaseId === handle)
        .map((h) => h.payload.event)
        .sort();
    expect(events(first)).toEqual(["lease.created", "lease.ended"]);
    expect(events(second)).toEqual(["lease.created", "lease.lost"]);
    expect((await call(path, "DELETE")).status).toBe(204);
    expect(await (await call("webhooks")).json()).toEqual({ webhooks: [] });
  } finally {
    await fleet.close();
    await node.server.stop(true);
    await sink.stop(true);
  }
});
