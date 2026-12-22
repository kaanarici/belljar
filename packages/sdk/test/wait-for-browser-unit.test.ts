// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import type { AcquireResult, SessionSpec } from "@belljar/contracts";
import { acquireWhenFree } from "../src/session-open.ts";

const spec = (deadlineMs: number) => ({ principalId: "p", egressPolicy: {}, deadlineMs }) as SessionSpec;

/** A host with `slots` browsers that remembers refusals by request id, as the router does. */
function host(slots: number) {
  let busy = 0;
  const seen = new Map<string, AcquireResult>();
  const deadlines: number[] = [];
  return {
    deadlines,
    calls: () => deadlines.length,
    release: () => void busy--,
    acquire: async (_spec: SessionSpec, requestId: string, deadlineMs: number): Promise<AcquireResult> => {
      deadlines.push(deadlineMs);
      const known = seen.get(requestId);
      if (known) return known;
      const result = (
        busy < slots
          ? { ok: true, leaseId: requestId }
          : {
              ok: false,
              outcome: "capacity_refused",
              requestId,
              reason: "no_eligible_nodes",
              retryAfterMs: 20,
            }
      ) as AcquireResult;
      if (result.ok) busy++;
      seen.set(requestId, result);
      return result;
    },
  };
}

describe("waiting for a free browser", () => {
  test("is off by default and gives up on time with the server's refusal", async () => {
    const full = host(0);
    expect(await acquireWhenFree(full, spec(Date.now() + 1_000), "r")).toMatchObject({ ok: false });
    expect(full.calls()).toBe(1);
    const started = performance.now();
    const wait = { waitMs: 120, fixedDeadline: false };
    expect(await acquireWhenFree(full, spec(Date.now() + 1_000), "r2", wait)).toMatchObject({
      outcome: "capacity_refused",
    });
    expect(performance.now() - started).toBeLessThan(400);
    expect(full.calls()).toBeGreaterThan(3);
  });

  test("everyone gets a browser once others finish, each with a full lifetime", async () => {
    const two = host(2);
    const got = await Promise.all(
      Array.from({ length: 10 }, async (_, i) => {
        const wait = { waitMs: 5_000, fixedDeadline: false };
        const result = await acquireWhenFree(two, spec(Date.now() + 1_000), `job-${i}`, wait);
        await Bun.sleep(20);
        two.release();
        return result.ok;
      }),
    );
    expect(got).toEqual(Array(10).fill(true));
    expect(Math.max(...two.deadlines)).toBeGreaterThan(Math.min(...two.deadlines));
  });

  test("stops when the browser closes and keeps a deadline the caller fixed", async () => {
    const full = host(0);
    let closed = false;
    setTimeout(() => {
      closed = true;
    }, 50);
    const started = performance.now();
    const at = Date.now() + 9_000;
    await acquireWhenFree(full, spec(at), "r", { waitMs: 5_000, fixedDeadline: true }, () => closed);
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(new Set(full.deadlines)).toEqual(new Set([at]));
  });

  test("does not retry a failure that waiting cannot fix", async () => {
    let calls = 0;
    const broken = {
      acquire: async () => {
        calls++;
        return {
          ok: false,
          outcome: "policy_refused",
          requestId: "r",
          reason: "x",
        } as unknown as AcquireResult;
      },
    };
    await acquireWhenFree(broken, spec(0), "r", { waitMs: 1_000, fixedDeadline: false });
    expect(calls).toBe(1);
  });
});
