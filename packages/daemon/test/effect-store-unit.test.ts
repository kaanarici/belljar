// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as Contracts from "@belljar/contracts";
import type { RuntimeSession } from "@belljar/runtime";
import { durableCounters, runDurableAct, settleEffect } from "../src/effect-gate.ts";
import { type Barrier, EffectStore, EffectStoreError } from "../src/effect-store.ts";
import { DaemonHttpError } from "../src/op-errors.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function harness(barrier?: Barrier) {
  const root = mkdtempSync(join(tmpdir(), "bj-effects-"));
  dirs.push(root);
  const syncs: string[] = [];
  const store = new EffectStore({
    root,
    trace: (e) => syncs.push(`${e.op}:${e.ok}`),
    ...(barrier ? { barrier } : {}),
  });
  const sends: string[] = [];
  const fake = (outcome: Partial<Contracts.ActReceipt>, opts: { refuseAtGate?: boolean } = {}) =>
    ({
      act: async (
        step: Contracts.ActionStep,
        _o: unknown,
        d?: { beforeEffect?: (g: object) => Promise<void> },
      ) => {
        const base = {
          actionId: "a",
          leaseId: "l",
          generation: 1,
          op: step.op,
          durationMs: 1,
          url: "u",
          title: "t",
        };
        try {
          await d?.beforeEffect?.({
            checkInterference: () => {},
            recheckTarget: async () => {
              if (opts.refuseAtGate) throw new Error("target_changed");
            },
          });
        } catch (error) {
          return {
            ...base,
            ok: false,
            outcome: "action_failed",
            effect: "refused",
            evidence: { reason: String(error) },
          };
        }
        sends.push(step.op);
        return { ...base, ok: true, outcome: "ok", effect: "confirmed", evidence: {}, ...outcome };
      },
    }) as unknown as RuntimeSession;
  const run = (key: string, runtime: RuntimeSession, target = "#buy") =>
    runDurableAct({
      store: () => store,
      project: "p",
      run: "r",
      key,
      step: { op: "click", target },
      options: { expect: { textContains: "Order confirmed" } },
      runtime,
      assertAuthorized: () => {},
      writer: { writer: "w", inc: 1 },
    });
  return { root, store, sends, syncs, fake, run };
}

const code = async (p: Promise<unknown>) => {
  try {
    await p;
    return "ok";
  } catch (error) {
    return error instanceof DaemonHttpError ? `${error.code}:${error.reason}` : String(error);
  }
};

describe("durable keyed act", () => {
  test("prepares with a barrier before the send, confirms once and replays the stored receipt", async () => {
    const h = harness();
    const ok = h.fake({});
    const first = await h.run("k1", ok);
    expect(first.idempotentReplay).toBe(false);
    const again = await h.run("k1", ok);
    expect(again.idempotentReplay).toBe(true);
    expect(h.sends).toEqual(["click"]);
    expect(h.syncs.every((s) => s.endsWith(":true"))).toBe(true);
    expect(h.syncs.length).toBeGreaterThanOrEqual(4);
    const files = readdirSync(join(h.root, "local", "p", "run-r"))
      .filter((n) => /^\d{12}$/.test(n))
      .sort();
    expect(files).toEqual(["000000000001", "000000000002"]);
    const rec = JSON.parse(readFileSync(join(h.root, "local", "p", "run-r", files[0] as string), "utf8"));
    expect(rec).toMatchObject({ schema: "belljar.record/1", seq: 1, pred: "genesis", kind: "prepare" });
    expect(rec.prepare.delegation).toEqual({ owner: "w", inc: 1 });
  });

  test("an unconfirmed send stays held, blocks the stream, and survives a fresh store", async () => {
    const h = harness();
    expect(await code(h.run("k1", h.fake({ effect: "suspected_noop", ok: false })))).toStartWith(
      "action_unknown_after_dispatch:effect_unconfirmed",
    );
    const fresh = new EffectStore({ root: h.root });
    const again = await code(
      runDurableAct({
        store: () => fresh,
        project: "p",
        run: "r",
        key: "k1",
        step: { op: "click", target: "#buy" },
        options: { expect: { textContains: "Order confirmed" } },
        runtime: h.fake({}),
        assertAuthorized: () => {},
        writer: { writer: "w2", inc: 2 },
      }),
    );
    expect(again).toBe("action_unknown_after_dispatch:effect_pending:needs_settlement");
    expect(await code(h.run("k2", h.fake({})))).toBe("operation_busy:effect_stream_blocked:k1");
    expect(h.sends).toEqual(["click"]);
    await settleEffect(h.store, "p", "r", "k1", true, "ledger shows 1", { writer: "s", inc: 0 });
    expect(await code(h.run("k1", h.fake({})))).toBe("idempotency_conflict:effect_settled:applied");
    expect(await code(h.run("k2", h.fake({})))).toBe("ok");
  });

  test("changed inputs on a used key are refused without a send", async () => {
    const h = harness();
    await h.run("k1", h.fake({}));
    expect(await code(h.run("k1", h.fake({}), "#other"))).toBe(
      "idempotency_conflict:effect_key_reused_with_changed_inputs",
    );
    expect(h.sends).toEqual(["click"]);
  });

  test("a failed barrier blocks the send and leaves no record", async () => {
    const failing: Barrier = {
      name: "fail",
      sync: () => {
        throw new EffectStoreError("barrier_failed", "injected");
      },
    };
    const h = harness(failing);
    expect(await code(h.run("k1", h.fake({})))).toBe(
      "service_unavailable:effect_prepare_failed:barrier_failed",
    );
    expect(h.sends).toEqual([]);
  });

  test("a target change after prepare is recorded as aborted_before_dispatch", async () => {
    const h = harness();
    const r = (await h.run("k1", h.fake({}, { refuseAtGate: true }))) as Contracts.ActReceipt;
    expect(r.effect).toBe("refused");
    expect(h.sends).toEqual([]);
    expect(await code(h.run("k1", h.fake({})))).toBe("ok");
    expect(h.sends).toEqual(["click"]);
  });

  test("a concurrent delivery of the same key is counted and joins the first", async () => {
    const h = harness();
    const before = durableCounters.duplicateDeliveries;
    const ok = h.fake({});
    const [a, b] = await Promise.all([h.run("k1", ok), h.run("k1", ok)]);
    expect(a).toBe(b);
    expect(durableCounters.duplicateDeliveries).toBe(before + 1);
    expect(h.sends).toEqual(["click"]);
  });

  test("a broken chain stops recovery fail-closed", async () => {
    const h = harness();
    await h.run("k1", h.fake({}));
    const dir = join(h.root, "local", "p", "run-r");
    writeFileSync(join(dir, "000000000004"), "{}");
    expect(() => new EffectStore({ root: h.root }).stream("p", "run-r").refresh()).toThrow(/stream_corrupt/);
    writeFileSync(join(dir, "000000000003"), "{}");
    expect(() => new EffectStore({ root: h.root }).stream("p", "run-r").refresh()).toThrow(
      /breaks the chain/,
    );
  });
});
