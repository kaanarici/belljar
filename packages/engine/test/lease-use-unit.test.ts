// SPDX-License-Identifier: Apache-2.0
import { afterEach, expect, setSystemTime, test } from "bun:test";
import { type SessionSpec, WIRE_LIMITS } from "@belljar/contracts";
import { ControlState } from "../src/control-state.ts";
import { MAX_RECEIPTS_PER_LEASE } from "../src/egress/broker-state.ts";
import { LeaseCustody, type LeaseRecordBase } from "../src/lease-custody.ts";
import { LeaseUse } from "../src/lease-use.ts";

const HOUR = 60 * 60_000;
const idle = WIRE_LIMITS.SESSION_IDLE_MS;
afterEach(() => {
  setSystemTime();
  delete process.env.BELLJAR_TEST_SESSION_IDLE_MS;
});

test("a lease is over half an hour after its last use, and while something holds it that half hour does not start", () => {
  const t0 = 1_800_000_000_000;
  setSystemTime(t0);
  const use = new LeaseUse();
  expect(use.endsAtMs()).toBe(t0 + idle);

  setSystemTime(t0 + 1_000);
  use.touch();
  expect(use.endsAtMs()).toBe(t0 + 1_000 + idle);

  const driver = use.hold();
  use.hold(t0 + 2 * HOUR);
  setSystemTime(t0 + HOUR);
  driver();
  driver();
  setSystemTime(t0 + 20 * HOUR);
  // The review was still open when the driver left, and ended by itself an hour later.
  expect(use.endsAtMs()).toBe(t0 + 2 * HOUR + idle);

  const second = use.hold(t0 + 23 * HOUR);
  setSystemTime(t0 + 21 * HOUR);
  second();
  expect(use.endsAtMs()).toBe(t0 + 21 * HOUR + idle);
});

function custodyWith(leaseId: string, ttlMs: number) {
  const custody = new LeaseCustody<LeaseRecordBase>({ fence: () => {}, release: async () => 1 });
  const spec = { principalId: "p", deadlineMs: Date.now() + ttlMs } as unknown as SessionSpec;
  const window = custody.window(spec, leaseId, spec.deadlineMs, { closed: false, maxConcurrent: 1 });
  if (!window.ok) throw new Error("refused");
  custody.track(leaseId, custody.newRecord(leaseId, spec, leaseId, window));
  return { custody, record: custody.require(leaseId) };
}

test("a day-long lease that nobody uses gives its place back, and says that is why", async () => {
  process.env.BELLJAR_TEST_SESSION_IDLE_MS = "150";
  const { custody, record } = custodyWith("l", 24 * HOUR);
  const release = record.use.hold();
  await Bun.sleep(400);
  expect(custody.activeCount).toBe(1);
  release();
  expect(custody.endsAt("l")?.reason).toBe("idle_expired");
  await Bun.sleep(400);
  expect(custody.activeCount).toBe(0);
  expect(record.reapedReceipt).toMatchObject({ reason: "idle_expired", outcome: "lease_expired" });
  // However it is asked afterwards, it is over: something letting go of it late does not bring it back.
  record.use.hold()();
  expect(custody.endsAt("l")).toEqual({ atMs: 0, reason: "idle_expired" });
});

test("a lease that is used to the end still ends at its deadline", async () => {
  process.env.BELLJAR_TEST_SESSION_IDLE_MS = "60";
  const { record } = custodyWith("l", 300);
  record.use.hold();
  await Bun.sleep(600);
  expect(record.reapedReceipt?.reason).toBe("deadline_expired");
});

test("what a session remembers of its own navigations stops growing, and keeps the newest", () => {
  const state = new ControlState({ egressPolicy: {}, sessionId: "s", readiness: {}, cdp: {} } as never);
  const total = 10 * MAX_RECEIPTS_PER_LEASE;
  for (let i = 1; i <= total; i++)
    state.recordTerminalOutcome({ actionId: String(i), outcome: "ok" } as never);
  expect(state.actions.length).toBeLessThanOrEqual(2 * MAX_RECEIPTS_PER_LEASE);
  expect(state.actions.at(-1)?.actionId).toBe(String(total));
});
