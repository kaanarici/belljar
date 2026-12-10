// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import { computeActionPayloadHash, executeAction, executeBatch, IdempotencyLedger } from "../src/executor.ts";

describe("IdempotencyLedger unit tests", () => {
  test("IdempotencyLedger canonicalizes key order and enforces bounded FIFO eviction", () => {
    const h1 = computeActionPayloadHash({ op: "fill", target: "#amount", value: "42" });
    const h2 = computeActionPayloadHash({ value: "42", target: "#amount", op: "fill" });
    const h3 = computeActionPayloadHash({ op: "fill", target: "#amount", value: "43" });
    expect(h1).toBe(h2);
    expect(h1).not.toBe(h3);

    const ledger = new IdempotencyLedger(2);
    const e1 = ledger.reserve("k1", "act", h1, Promise.resolve({} as never))!;
    expect(e1).not.toBeNull();
    expect(ledger.complete("k1", e1, {} as never)).toBe(true);
    const e2 = ledger.reserve("k2", "act", h2, Promise.resolve({} as never))!;
    expect(e2).not.toBeNull();
    expect(ledger.complete("k2", e2, {} as never)).toBe(true);
    const e3 = ledger.reserve("k3", "act", h3, Promise.resolve({} as never))!;
    expect(e3).not.toBeNull();
    expect(ledger.complete("k3", e3, {} as never)).toBe(true);

    expect(ledger.size).toBe(2);
    expect(ledger.get("k1")).toBeUndefined();
    expect(ledger.get("k2")).toBeDefined();
    expect(ledger.get("k3")).toBeDefined();
  });

  test("IdempotencyLedger NEVER evicts in-flight reservations, enforces entry identity in complete(), and refuses new keys at capacity", async () => {
    const ledger = new IdempotencyLedger(2);
    const hA = computeActionPayloadHash({ op: "click", target: "#a" });
    const hB = computeActionPayloadHash({ op: "click", target: "#b" });
    const hC = computeActionPayloadHash({ op: "click", target: "#c" });

    const pendingA = new Promise<never>(() => {});
    const pendingB = new Promise<never>(() => {});
    const entryA = ledger.reserve("a", "act", hA, pendingA)!;
    const entryB = ledger.reserve("b", "act", hB, pendingB)!;
    expect(entryA).not.toBeNull();
    expect(entryB).not.toBeNull();

    // Reserving "c" while "a" and "b" are both in-flight MUST return null and MUST NOT evict "a"!
    const entryC = ledger.reserve("c", "act", hC, Promise.resolve({} as never));
    expect(entryC).toBeNull();
    expect(ledger.size).toBe(2);
    expect(ledger.get("a")).toBe(entryA);
    expect(ledger.get("b")).toBe(entryB);
    expect(ledger.get("c")).toBeUndefined();

    // complete() MUST verify expectedEntry identity (stale reservation cannot overwrite newer entry)
    ledger.abort("a", entryA);
    const newEntryA = ledger.reserve("a", "act", hA, pendingA)!;
    expect(newEntryA).not.toBeNull();
    expect(ledger.complete("a", entryA, { actionId: "stale" } as never)).toBe(false);
    expect(ledger.get("a")?.status).toBe("in_flight");

    // executeAction and executeBatch deterministically refuse with idempotency_ledger_full when full of in-flight keys
    const mockControl = { leaseId: "l1", generation: 1 } as never;
    const mockCapture = {} as never;
    const actRefused = await executeAction(
      mockControl,
      null,
      mockCapture,
      { op: "click", target: "#c" },
      { idempotencyKey: "c" },
      { idempotencyLedger: ledger },
    );
    expect(actRefused.ok).toBe(false);
    expect(actRefused.outcome).toBe("action_failed");
    expect(actRefused.effect).toBe("refused");
    expect(actRefused.evidence.reason).toBe("idempotency_ledger_full");
    expect(ledger.get("a")).toBe(newEntryA);
    expect(ledger.get("b")).toBe(entryB);

    const batchRefused = await executeBatch(
      mockControl,
      null,
      mockCapture,
      [{ op: "click", target: "#c" }],
      { idempotencyKey: "c" },
      { idempotencyLedger: ledger },
    );
    expect(batchRefused.ok).toBe(false);
    expect(batchRefused.outcome).toBe("action_failed");
    expect(batchRefused.effect).toBe("refused");
    expect(batchRefused.evidence?.reason).toBe("idempotency_ledger_full");
    expect(batchRefused.steps[0]?.effect).toBe("refused");
    expect(batchRefused.steps[0]?.evidence?.reason).toBe("idempotency_ledger_full");
  });
});
