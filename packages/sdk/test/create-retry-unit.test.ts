// SPDX-License-Identifier: Apache-2.0
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { createBrowser } from "../src/browser.ts";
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

test("an answer that is not an HTTP error class still ends it, and a dropped connection does not", async () => {
  const invalid = provider([
    unknown,
    () => refused("invalid_argument", 400),
    () => refused("unauthorized", 401),
  ]);
  await expect(invalid.acquire()).rejects.toMatchObject({ code: "invalid_argument" });
  expect(invalid.sent).toHaveLength(2);
  const dropped = provider([
    unknown,
    () => {
      throw Object.assign(new Error("reset"), { code: "ECONNRESET" });
    },
    () => refused("lease_lost", 410),
  ]);
  await expect(dropped.acquire()).rejects.toMatchObject({ code: "lease_lost" });
  expect(dropped.sent).toHaveLength(3);
});

test("a hung request does not outlast the time limit", async () => {
  const started = performance.now();
  let calls = 0;
  const pending = settleCreate(async (signal) => {
    if (++calls === 1) throw new RemoteHttpError({ status: 503, code: "placement_unknown" });
    return new Promise<never>((_, reject) => {
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  }, 500);
  await expect(pending).rejects.toMatchObject({ code: "placement_unknown" });
  expect(performance.now() - started).toBeLessThan(1_200);
});

test("closing the browser while a create is unsettled ends the lease it made and hands out nothing", async () => {
  const calls: string[] = [];
  const entered = Promise.withResolvers<void>();
  const browser = createBrowser({
    endpoint: "http://127.0.0.1:1",
    apiKey: "k",
    fetch: (async (url: string, init: RequestInit) => {
      calls.push(`${init.method} ${new URL(url).pathname}`);
      if (init.method === "DELETE") return Response.json({});
      if (calls.length === 1) {
        entered.resolve();
        return unknown();
      }
      const acquired = { ok: true, leaseId: "stray", generation: 1, deadlineMs: Date.now() + 60_000 };
      return Response.json({ handle: "stray-handle", acquired, status: { generation: 1 } }, { status: 201 });
    }) as unknown as typeof fetch,
  });
  const opening = browser.open({ allow: [] });
  const outcome = opening.then(
    () => "opened",
    (error: Error) => error.name,
  );
  await entered.promise;
  await browser.close();
  expect(await outcome).toBe("SessionClosedError");
  expect(calls).toEqual(["POST /v1/leases", "POST /v1/leases", "DELETE /v1/leases/stray-handle"]);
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
