// SPDX-License-Identifier: Apache-2.0
// BelljarBrowser webhook DLQ methods over a real WebhookRegistry behind a Bun.serve stub (no Chrome).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type LeaseProvider, verifyWebhookSignature, WebhookRegistry } from "@belljar/contracts";
import { SqliteControlStore } from "@belljar/contracts/control-store";
import {
  type BelljarBrowser,
  createBrowser,
  RemoteLeaseProvider,
  type WebhookDeadLetter,
} from "../src/index.ts";

const KEYS: Record<string, string> = {
  "Bearer belljar_sk_dlq_alice_unit_1234": "alice",
  "Bearer belljar_sk_dlq_bob_unit_5678": "bob",
};
const SECRET = "dlq-sdk-unit-secret-0123456789";

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await Bun.sleep(10);
  }
}

describe("BelljarBrowser webhook DLQ (no Chrome)", () => {
  const hits: { body: string; headers: Headers }[] = [];
  const rx = { status: 500 };
  let receiver: ReturnType<typeof Bun.serve>;
  let daemon: ReturnType<typeof Bun.serve>;
  let store: SqliteControlStore;
  let registry: WebhookRegistry;
  let alice: BelljarBrowser;
  let bob: BelljarBrowser;

  beforeAll(() => {
    receiver = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        hits.push({ body: await req.text(), headers: req.headers });
        return new Response(null, { status: rx.status });
      },
    });
    store = new SqliteControlStore(":memory:");
    registry = new WebhookRegistry({
      allowLoopbackWebhooks: true,
      controlStore: store,
      maxAttempts: 2,
      retryBackoffMs: 10,
      dlqPollIntervalMs: 15,
    });
    daemon = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const principal = KEYS[req.headers.get("authorization") ?? ""];
        if (!principal) return Response.json({ error: { code: "unauthorized" } }, { status: 401 });
        return registry.handle(req, principal, crypto.randomUUID());
      },
    });
    const endpoint = `http://127.0.0.1:${daemon.port}`;
    alice = createBrowser({ endpoint, apiKey: "belljar_sk_dlq_alice_unit_1234" });
    bob = createBrowser({ endpoint, apiKey: "belljar_sk_dlq_bob_unit_5678" });
  });

  afterAll(async () => {
    await Promise.all([alice.close(), bob.close()]);
    await registry.close();
    await store.close();
    daemon.stop(true);
    receiver.stop(true);
  });

  test("list, filter, retry and delete dead letters through the SDK", async () => {
    const url = `http://127.0.0.1:${receiver.port}/hook`;
    const { webhook } = await alice.registerWebhook({ url, events: ["recording.ready"], secret: SECRET });
    const other = await alice.registerWebhook({ url, events: ["lease.ended"], secret: SECRET });
    registry.emit("alice", "recording.ready", "lease-1");
    registry.emit("alice", "recording.ready", "lease-2");
    registry.emit("alice", "lease.ended", "lease-3");
    await waitFor(async () => (await alice.listWebhookDlq()).length === 3);
    expect(hits.length).toBe(6);

    const all: WebhookDeadLetter[] = await alice.listWebhookDlq();
    expect(all.map((letter) => letter.status)).toEqual(["dead_letter", "dead_letter", "dead_letter"]);
    const mine = await alice.listWebhookDlq({ webhookId: webhook.id });
    expect(mine).toHaveLength(2);
    for (const letter of mine)
      expect(letter).toMatchObject({
        webhookId: webhook.id,
        event: "recording.ready",
        attempts: 2,
        maxAttempts: 2,
        lastStatus: 500,
        lastError: "http_500",
      });
    expect(mine.map((letter) => letter.leaseId).sort()).toEqual(["lease-1", "lease-2"]);
    expect(JSON.stringify(all)).not.toContain(SECRET);
    expect(JSON.stringify(all)).not.toContain("payloadJson");
    expect(await alice.listWebhookDlq({ webhookId: webhook.id, limit: 1 })).toHaveLength(1);
    expect(await alice.listWebhookDlq({ webhookId: other.webhook.id })).toHaveLength(1);
    expect(await bob.listWebhookDlq()).toEqual([]);

    const [target] = mine;
    if (!target) throw new Error("missing dead letter");
    await expect(bob.retryWebhookDelivery(target.deliveryId)).rejects.toMatchObject({ status: 404 });
    expect(await bob.deleteWebhookDelivery(target.deliveryId)).toBe(false);

    rx.status = 200;
    const retried = await alice.retryWebhookDelivery(target.deliveryId);
    expect(retried).toMatchObject({ deliveryId: target.deliveryId, status: "pending", attempts: 0 });
    await waitFor(() => hits.length === 7 && registry.outstanding === 0);
    const delivered = hits[6];
    if (!delivered) throw new Error("missing redelivery");
    expect(delivered.headers.get("x-belljar-delivery-id")).toBe(target.deliveryId);
    expect(
      verifyWebhookSignature(delivered.body, delivered.headers.get("x-belljar-signature-256"), SECRET),
    ).toBe(true);
    await waitFor(async () => (await alice.listWebhookDlq()).length === 2);
    await expect(alice.retryWebhookDelivery(target.deliveryId)).rejects.toMatchObject({ status: 404 });

    const [rest] = await alice.listWebhookDlq({ webhookId: other.webhook.id });
    if (!rest) throw new Error("missing dead letter");
    expect(await alice.deleteWebhookDelivery(rest.deliveryId)).toBe(true);
    expect(await alice.deleteWebhookDelivery(rest.deliveryId)).toBe(false);
    expect(await alice.deleteWebhookDelivery("no-such-delivery")).toBe(false);
    expect(await alice.listWebhookDlq()).toHaveLength(1);
  });

  test("invalid ids and limits throw before any request, and RemoteLeaseProvider keeps webhook methods", async () => {
    const before = hits.length;
    for (const bad of ["", "../retry", "a/b", "id?x=1", "id with space", "x".repeat(129)]) {
      const invalid = new TypeError("invalid_delivery_id");
      await expect(alice.retryWebhookDelivery(bad)).rejects.toThrow(invalid);
      await expect(alice.deleteWebhookDelivery(bad)).rejects.toThrow(invalid);
    }
    await expect(alice.listWebhookDlq({ webhookId: "a/b" })).rejects.toThrow(TypeError);
    // Dots are valid server webhook/delivery ids (P2-16).
    expect(await alice.listWebhookDlq({ webhookId: "hook.v1" })).toEqual([]);
    for (const limit of [0, -1, 1.5, 201, Number.NaN])
      await expect(alice.listWebhookDlq({ limit })).rejects.toThrow(new TypeError("invalid_limit"));
    expect(hits.length).toBe(before);

    // P1-4: RemoteLeaseProvider preserves direct webhook forwarding methods.
    const provider = new RemoteLeaseProvider({
      endpoint: `http://127.0.0.1:${daemon.port}`,
      apiKey: "belljar_sk_dlq_bob_unit_5678",
    });
    const created = await provider.registerWebhook({
      url: `http://127.0.0.1:${receiver.port}/hook`,
      events: ["lease.ended"],
      secret: SECRET,
    });
    expect((await provider.listWebhooks()).map((w) => w.id)).toContain(created.webhook.id);
    expect(await provider.deleteWebhook(created.webhook.id)).toBe(true);
  });

  test("a browser without a remote endpoint refuses the DLQ methods clearly", async () => {
    const refuse = async () => Promise.reject(new Error("unused"));
    const provider: LeaseProvider = { acquire: refuse, ready: refuse, openControl: refuse, end: refuse };
    const local = createBrowser({ provider });
    const remoteOnly = "This operation requires a remote endpoint";
    expect(() => local.listWebhookDlq()).toThrow(remoteOnly);
    expect(() => local.retryWebhookDelivery("abc")).toThrow(remoteOnly);
    expect(() => local.deleteWebhookDelivery("abc")).toThrow(remoteOnly);
    await local.close();
  });
});
