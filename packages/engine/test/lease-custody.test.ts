// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import {
  ControlAuthError,
  LeaseExpiredError,
  type PendingLease,
  type ReadinessReceipt,
  type SessionSpec,
} from "@belljar/contracts";
import { type CdpTransport, QuietCdpClient } from "../src/cdp.ts";
import type { SlotControlBinding } from "../src/lease-capacity.ts";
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

function scriptedBinding(): SlotControlBinding {
  let deliver: ((raw: string) => void) | undefined;
  const transport: CdpTransport = {
    send(raw: string) {
      const msg = JSON.parse(raw) as { id: number; method: string; sessionId?: string };
      const result: Record<string, unknown> =
        msg.method === "Page.getFrameTree"
          ? { frameTree: { frame: { id: `frame-${msg.sessionId ?? "main"}` } } }
          : msg.method === "Page.createIsolatedWorld"
            ? { executionContextId: 7 }
            : msg.method === "Runtime.evaluate"
              ? { result: { value: "ok" } }
              : {};
      queueMicrotask(() => deliver?.(JSON.stringify({ id: msg.id, result })));
    },
    onMessage(handler) {
      deliver = handler;
    },
    onClose() {},
    close() {},
  };
  return {
    cdp: new QuietCdpClient(transport),
    sessionId: "sess-1",
    broker: { getReceipts: () => [], hasUpstreamProxy: false } as unknown as SlotControlBinding["broker"],
  };
}

async function openAttachedOwner(custody: LeaseCustody<LeaseRecordBase>, leaseId: string, ttlMs: number) {
  const now = Date.now();
  const spec = {
    principalId: "p",
    deadlineMs: now + ttlMs,
    egressPolicy: { allowPublicInternet: true, followOffsiteRedirects: true },
  } as unknown as SessionSpec;
  const window = custody.window(spec, leaseId, spec.deadlineMs, { closed: false, maxConcurrent: 4 });
  if (!window.ok) throw new Error("refused");
  const acquired = custody.track(leaseId, custody.newRecord(leaseId, spec, leaseId, window));
  if (!acquired.ok) throw new Error("not ok");
  const record = custody.require(leaseId);
  record.machine.transition("allocated", acquired.generation, now);
  const gen = record.machine.transition("rebinding", acquired.generation, now);
  const ready = custody.issueReady(acquired as PendingLease, record, gen, now, {
    engineVersion: "test",
  } as ReadinessReceipt);
  const control = await custody.attachControl(ready.lease, "full", { token: ready.controlToken.token }, () =>
    scriptedBinding(),
  );
  return { record, ready, control };
}

describe("LeaseCustody owner control token lifetime", () => {
  afterEach(() => {
    setSystemTime();
  });

  test("owner keeps acting past the old 60 s token TTL for the full lease lifetime", async () => {
    const t0 = 1_700_000_000_000;
    setSystemTime(t0);
    const { custody } = harness(0);
    try {
      const { control } = await openAttachedOwner(custody, "l-long", 5 * 60_000);
      expect(await control.evaluateIsolated("1")).toBe("ok");

      setSystemTime(t0 + 62_000);
      expect(await control.evaluateIsolated("2")).toBe("ok");

      setSystemTime(t0 + 299_000);
      expect(await control.evaluateIsolated("3")).toBe("ok");
    } finally {
      await Promise.all(custody.endAll("pool_shutdown", []));
    }
  });

  test("revoking or expiring the lease immediately rejects the owner token", async () => {
    const t0 = 1_700_000_000_000;
    setSystemTime(t0);
    const { custody } = harness(0);
    try {
      const revoked = await openAttachedOwner(custody, "l-revoke", 5 * 60_000);
      setSystemTime(t0 + 62_000);
      expect(await revoked.control.evaluateIsolated("0")).toBe("ok");
      custody.revoke("l-revoke", revoked.ready.lease.generation);
      let revokeErr: unknown;
      try {
        await revoked.control.evaluateIsolated("1");
      } catch (error) {
        revokeErr = error;
      }
      expect(revokeErr).toBeInstanceOf(ControlAuthError);
      expect((revokeErr as ControlAuthError).reason).toBe("token_revoked");
      expect(() =>
        custody.tokens.verify({
          leaseId: "l-revoke",
          generation: revoked.ready.lease.generation,
          principalId: "p",
          rawToken: revoked.ready.controlToken.token,
          requestedCapability: "full",
        }),
      ).toThrow(ControlAuthError);

      setSystemTime(t0);
      const expired = await openAttachedOwner(custody, "l-expire", 5 * 60_000);
      setSystemTime(t0 + 5 * 60_000 + 1);
      await expect(expired.control.evaluateIsolated("1")).rejects.toThrow(LeaseExpiredError);
      let expireErr: unknown;
      try {
        custody.tokens.verify({
          leaseId: "l-expire",
          generation: expired.ready.lease.generation,
          principalId: "p",
          rawToken: expired.ready.controlToken.token,
          requestedCapability: "full",
        });
      } catch (error) {
        expireErr = error;
      }
      expect(expireErr).toBeInstanceOf(ControlAuthError);
      expect((expireErr as ControlAuthError).reason).toBe("token_expired");
    } finally {
      await Promise.all(custody.endAll("pool_shutdown", []));
    }
  });
});
