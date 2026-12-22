// SPDX-License-Identifier: Apache-2.0
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { settleCreate } from "../src/create-retry.ts";
import { RemoteHttpError } from "../src/remote-control.ts";
import { RemoteLeaseProvider } from "../src/remote-provider.ts";

const unknown = () =>
  Response.json({ error: { code: "placement_unknown", reason: "node_create_uncertain" } }, { status: 503 });
const refused = (code: string, status: number) => Response.json({ error: { code } }, { status });

function provider(answers: (() => Response)[]) {
  const sent: string[] = [];
  const remote = new RemoteLeaseProvider({
    endpoint: "http://127.0.0.1:1",
    apiKey: "k",
    fetch: (async (_url: string, init: RequestInit) => {
      const key = new Headers(init.headers).get("idempotency-key");
      sent.push(`${key} ${createHash("sha256").update(String(init.body)).digest("hex")}`);
      return (answers.shift() ?? unknown)();
    }) as unknown as typeof fetch,
  });
  const deadlineMs = Date.now() + 60_000;
  const spec = { principalId: "p", egressPolicy: {}, deadlineMs, renderProfile: { mode: "headless-new" } };
  return { sent, acquire: () => remote.acquire(spec as never, "job-1", deadlineMs) };
}

test("an uncertain create is settled with the same key and body, and returns the lease already made", async () => {
  const lease = { ok: true, leaseId: "made-the-first-time", generation: 1 };
  const { sent, acquire } = provider([
    unknown,
    // The router itself may be restarting while the question is open.
    () => refused("service_unavailable", 503),
    () => Response.json({ handle: "h", acquired: lease, status: { generation: 1 } }, { status: 201 }),
  ]);
  expect(await acquire()).toMatchObject({ leaseId: "made-the-first-time" });
  expect(sent).toHaveLength(3);
  expect(new Set(sent).size).toBe(1);
});

test("a clear answer is never retried", async () => {
  for (const [code, status] of [
    ["service_unavailable", 503],
    ["unauthorized", 401],
    ["idempotency_conflict", 409],
  ] as const) {
    const { sent, acquire } = provider([() => refused(code, status)]);
    await expect(acquire()).rejects.toMatchObject({ code });
    expect(sent).toHaveLength(1);
  }
  const lost = provider([unknown, () => refused("lease_lost", 410)]);
  await expect(lost.acquire()).rejects.toMatchObject({ code: "lease_lost" });
  expect(lost.sent).toHaveLength(2);
});

test("it gives up on time and says the outcome is unknown", async () => {
  const started = performance.now();
  let calls = 0;
  const failing = settleCreate(async () => {
    calls++;
    throw new RemoteHttpError({ status: 503, code: "placement_unknown" });
  }, 600);
  await expect(failing).rejects.toMatchObject({ code: "placement_unknown" });
  expect(calls).toBeGreaterThan(1);
  expect(performance.now() - started).toBeLessThan(1_500);
});
