// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import type { SessionSpec } from "@belljar/contracts";
import { LeaseCustody, type LeaseRecordBase } from "../src/lease-custody.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function harness(failures: number) {
  let left = failures;
  const released: string[] = [];
  const custody = new LeaseCustody<LeaseRecordBase>({
    fence: () => {},
    release: async (record) => {
      if (left-- > 0) throw new Error("chrome_kill_unconfirmed");
      released.push(record.requestId);
      return 4242;
    },
  });
  const acquire = (leaseId: string, ttlMs: number) => {
    const spec = { principalId: "p", deadlineMs: Date.now() + ttlMs } as unknown as SessionSpec;
    const window = custody.window(spec, leaseId, spec.deadlineMs, { closed: false, maxConcurrent: 4 });
    if (!window.ok) throw new Error("refused");
    custody.track(leaseId, custody.newRecord(leaseId, spec, leaseId, window));
    return custody.require(leaseId);
  };
  return { custody, released, acquire };
}

describe("LeaseCustody deadline enforcement", () => {
  test("a failed deadline teardown retries until the lease is reaped", async () => {
    const { custody, released, acquire } = harness(1);
    const record = acquire("l1", 10);
    await sleep(40);
    expect(record.machine.state).toBe("revoked");
    expect(record.endingPromise).toBeDefined();
    await sleep(400);
    expect(record.machine.state).toBe("reaped");
    expect(record.reapedReceipt?.reason).toBe("deadline_expired");
    expect(released).toEqual(["l1"]);
    expect(custody.activeCount).toBe(0);
  });

  test("a client end during a deadline backoff retries now instead of waiting it out", async () => {
    const { custody, acquire } = harness(1);
    const record = acquire("l1", 10);
    await sleep(40);
    const startedMs = Date.now();
    const receipt = await custody.end("l1", record.machine.generation, "client_ended");
    expect(Date.now() - startedMs).toBeLessThan(150);
    expect(receipt.reason).toBe("deadline_expired");
    expect(record.machine.state).toBe("reaped");
  });

  test("a standalone revoke keeps the deadline armed", async () => {
    const { custody, acquire } = harness(0);
    const record = acquire("l1", 20);
    expect(custody.revoke("l1", record.machine.generation)).toBe(record);
    await sleep(60);
    expect(record.machine.state).toBe("reaped");
    expect(custody.activeCount).toBe(0);
  });

  test("a failed client end leaves the deadline to finish the teardown", async () => {
    const { custody, acquire } = harness(1);
    const record = acquire("l1", 30);
    await expect(custody.end("l1", record.machine.generation, "client_ended")).rejects.toThrow();
    expect(record.endingPromise).toBeUndefined();
    await sleep(70);
    expect(record.machine.state).toBe("reaped");
    expect(record.reapedReceipt?.reason).toBe("deadline_expired");
  });

  test("endAll stops deadline retries and reports the failure", async () => {
    const { custody, acquire } = harness(Number.POSITIVE_INFINITY);
    const record = acquire("l1", 10);
    await sleep(40);
    const errors: unknown[] = [];
    await Promise.all(custody.endAll("pool_shutdown", errors));
    expect(errors).toHaveLength(1);
    expect(record.endingPromise).toBeUndefined();
    expect(record.machine.state).toBe("revoked");
  });
});
