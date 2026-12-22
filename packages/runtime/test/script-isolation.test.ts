// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import {
  type ActionStep,
  type ActOptions,
  type ActReceipt,
  type BatchActionReceipt,
  type BatchRunOptions,
  type BrowserControl,
  createEmptyResourceByteMap,
  type HandoffDetection,
  type NavigateOptions,
  type NavigateResult,
} from "@belljar/contracts";
import { executeBatch } from "../src/executor.ts";
import { NetworkCapture } from "../src/network-capture.ts";
import { executeSandboxedScript, type ScriptRuntimeTarget } from "../src/script.ts";

function makeBaseRuntime(overrides: Partial<ScriptRuntimeTarget> = {}): ScriptRuntimeTarget {
  return {
    goto: async () => {
      throw new Error("unexpected goto");
    },
    snapshot: async () => {
      throw new Error("unexpected snapshot");
    },
    act: async () => {
      throw new Error("unexpected act");
    },
    run: async () => {
      throw new Error("unexpected run");
    },
    detectHandoff: async (): Promise<HandoffDetection> => ({
      needed: false,
      url: "https://example.test",
    }),
    ...overrides,
  };
}

function makeActReceipt(step: ActionStep): ActReceipt {
  return {
    actionId: "act-1",
    leaseId: "lease-1",
    generation: 1,
    op: step.op,
    durationMs: 1,
    ok: true,
    outcome: "ok",
    effect: "confirmed",
    evidence: {},
    url: "https://example.test",
    title: "Test",
  };
}

function makeNavResult(url: string): NavigateResult {
  return {
    receipt: {
      actionId: "nav-1",
      leaseId: "lease-1",
      generation: 1,
      verb: "navigate",
      startedAtMs: Date.now(),
      durationMs: 1,
      outcome: "ok",
    },
    url,
    finalUrl: url,
    status: 200,
    navMs: 1,
  };
}

describe("Sandboxed /script worker isolation & op-lane custody", () => {
  test("60ms timeout forcibly terminates post-await 250ms busy loop in <180ms without returning ok:true", async () => {
    const runtime = makeBaseRuntime();
    const t0 = performance.now();
    const res = await executeSandboxedScript(
      runtime,
      `
        await page.sleep(1);
        const end = Date.now() + 250;
        while (Date.now() < end) {}
        return "escaped_deadline";
      `,
      { timeoutMs: 60 },
    );
    const wallMs = performance.now() - t0;

    expect(res.ok).toBe(false);
    expect(res.errorCode).toBe("timeout");
    expect(res.error).toContain("script_timeout");
    expect(res.opsExecuted).toBe(1);
    expect(res.value).toBeUndefined();
    expect(wallMs).toBeLessThan(180);
  });

  test("delayed navigation + 80ms timeout aborts navigation and holds lane until navigation settles", async () => {
    const events: string[] = [];
    let navAborted = false;
    let navSettled = false;

    const runtime = makeBaseRuntime({
      goto: async (url: string, options?: NavigateOptions) => {
        events.push(`goto_start:${url}`);
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            events.push("goto_finished_unaborted");
            resolve();
          }, 300);
          options?.signal?.addEventListener(
            "abort",
            () => {
              navAborted = true;
              events.push("goto_abort_received");
              // Simulate non-instant teardown/cancel work taking 50ms before the op truly settles.
              setTimeout(() => {
                clearTimeout(timer);
                navSettled = true;
                events.push("goto_settled");
                resolve();
              }, 50);
            },
            { once: true },
          );
        });
        return makeNavResult(url);
      },
    });

    // Simulate an exclusive op lane: next queued op starts immediately after executeSandboxedScript resolves.
    let laneReleased = false;
    const scriptPromise = executeSandboxedScript(
      runtime,
      `await page.goto("https://example.test/slow"); return "done";`,
      { timeoutMs: 80 },
    ).then((result) => {
      laneReleased = true;
      events.push("lane_released");
      return result;
    });

    const nextQueuedOpPromise = scriptPromise.then(() => {
      events.push(`next_op_start:navSettled=${navSettled}`);
      return { navSettled, navAborted, laneReleased };
    });

    const [scriptRes, nextOpState] = await Promise.all([scriptPromise, nextQueuedOpPromise]);

    expect(scriptRes.ok).toBe(false);
    expect(scriptRes.errorCode).toBe("timeout");
    expect(navAborted).toBe(true);
    expect(nextOpState.navSettled).toBe(true);
    expect(events.indexOf("goto_settled")).toBeLessThan(events.indexOf("lane_released"));
    expect(events.indexOf("lane_released")).toBeLessThan(events.indexOf("next_op_start:navSettled=true"));
  });

  test("un-awaited page.click before return is aborted and settled before releasing lane; overlapping ops are strictly serialized", async () => {
    let activeOps = 0;
    let maxConcurrentOps = 0;
    let clickSettled = false;
    let clickAborted = false;
    let secondClickDispatched = false;

    const runtime = makeBaseRuntime({
      act: async (step: ActionStep, options?: ActOptions) => {
        activeOps += 1;
        maxConcurrentOps = Math.max(maxConcurrentOps, activeOps);
        try {
          if (step.op === "click" && step.target === "#second") {
            secondClickDispatched = true;
            return makeActReceipt(step);
          }
          await new Promise<void>((resolve) => {
            const t = setTimeout(() => {
              clickSettled = true;
              resolve();
            }, 150);
            options?.signal?.addEventListener(
              "abort",
              () => {
                clickAborted = true;
                setTimeout(() => {
                  clearTimeout(t);
                  clickSettled = true;
                  resolve();
                }, 25);
              },
              { once: true },
            );
          });
          return makeActReceipt(step);
        } finally {
          activeOps -= 1;
        }
      },
    });

    const res = await executeSandboxedScript(
      runtime,
      `
        void page.click("#first");
        void page.click("#second");
        return "early_return";
      `,
      { timeoutMs: 2_000 },
    );

    expect(res.ok).toBe(true);
    expect(res.value).toBe("early_return");
    expect(maxConcurrentOps).toBe(1);
    expect(activeOps).toBe(0);
    expect(clickAborted).toBe(true);
    expect(clickSettled).toBe(true);
    // Second queued un-awaited click must be dropped when script completes.
    expect(secondClickDispatched).toBe(false);
  });

  test("concurrent Promise.all page.* calls serialize strictly with max concurrency 1", async () => {
    let activeOps = 0;
    let maxConcurrentOps = 0;
    const order: string[] = [];

    const runtime = makeBaseRuntime({
      act: async (step: ActionStep) => {
        activeOps += 1;
        maxConcurrentOps = Math.max(maxConcurrentOps, activeOps);
        const label = step.op === "click" ? String(step.target) : step.op;
        order.push(`start:${label}`);
        await new Promise((r) => setTimeout(r, 15));
        order.push(`end:${label}`);
        activeOps -= 1;
        return makeActReceipt(step);
      },
    });

    const res = await executeSandboxedScript(
      runtime,
      `
        await Promise.all([page.click("#a"), page.click("#b")]);
        return "ok";
      `,
      { timeoutMs: 2_000 },
    );

    expect(res.ok).toBe(true);
    expect(maxConcurrentOps).toBe(1);
    expect(order).toEqual(["start:#a", "end:#a", "start:#b", "end:#b"]);
  });

  test("oversized RPC arguments are rejected inside worker before crossing back", async () => {
    let hostCalled = false;
    const runtime = makeBaseRuntime({
      act: async (step: ActionStep) => {
        hostCalled = true;
        return makeActReceipt(step);
      },
    });

    const res = await executeSandboxedScript(
      runtime,
      `
        await page.fill("#input", "X".repeat(700_000));
        return "nope";
      `,
      { timeoutMs: 2_000 },
    );

    expect(res.ok).toBe(false);
    expect(res.errorCode).toBe("result_too_large");
    expect(hostCalled).toBe(false);
  });

  test("executeBatch checks AbortSignal before each step and stops subsequent effects", async () => {
    const abort = new AbortController();
    let step2Executed = false;
    const mockControl: BrowserControl = {
      leaseId: "lease-batch",
      generation: 1,
      capability: "full",
      role: "owner",
      navigate: async (url) => makeNavResult(url),
      evaluateIsolated: async <T = unknown>(expr: string): Promise<T> => {
        if (expr.includes("step-2-must-not-run")) {
          step2Executed = true;
        }
        if (expr.includes("step-1")) {
          abort.abort(new Error("cancelled_mid_batch"));
          return "step-1-done" as T;
        }
        return "" as T;
      },
      waitForSelector: async () => true,
      queryText: async () => "",
      screenshot: async () => new Uint8Array(),
      networkReceipts: () => [],
      bytesByResourceType: () => createEmptyResourceByteMap(),
      flightTrace: () => ({
        leaseId: "lease-batch",
        generation: 1,
        principalId: "p1",
        startedAtMs: Date.now(),
        terminalOutcome: "ok",
        actions: [],
        network: [],
        bytesByResourceType: createEmptyResourceByteMap(),
      }),
      close: async () => {},
    };
    const capture = new NetworkCapture(null, { allowNetworkToggle: false });
    const receipt: BatchActionReceipt = await executeBatch(
      mockControl,
      null,
      capture,
      [
        { op: "eval", fn: "() => 'step-1'" },
        { op: "eval", fn: "() => 'step-2-must-not-run'" },
      ],
      { settle: false, signal: abort.signal } satisfies BatchRunOptions,
    );

    expect(receipt.steps.length).toBe(1);
    expect(receipt.ok).toBe(false);
    expect(receipt.outcome).toBe("action_failed");
    expect(receipt.detail).toContain("action_aborted");
    expect(step2Executed).toBe(false);
  });

  test("page.sleep exceeding script timeoutMs never resolves early before deadlineTimer fires", async () => {
    const runtime = makeBaseRuntime();
    for (let i = 0; i < 10; i++) {
      const res = await executeSandboxedScript(runtime, `await page.sleep(2000); return "late";`, {
        timeoutMs: 40,
      });
      expect(res.ok).toBe(false);
      expect(res.errorCode).toBe("timeout");
    }
  });
});
