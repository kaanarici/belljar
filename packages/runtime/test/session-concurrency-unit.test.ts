// SPDX-License-Identifier: Apache-2.0
import { describe, expect, mock, test } from "bun:test";
import {
  ActionUnknownAfterDispatchError,
  type BrowserControl,
  type NavigateResult,
} from "@belljar/contracts";
import * as engineInternal from "@belljar/engine/internal";

type GuardedHandle = NonNullable<ReturnType<typeof engineInternal.getGuardedControlBridge>>;
const fakeHandles = new WeakMap<BrowserControl, GuardedHandle>();
const realEngine = { ...engineInternal };
mock.module("@belljar/engine/internal", () => ({
  ...realEngine,
  getGuardedControlBridge: (control: BrowserControl) =>
    fakeHandles.get(control) ?? realEngine.getGuardedControlBridge(control),
}));

const { extractCdpBridge } = await import("../src/cdp-bridge.ts");
const { HandoffController } = await import("../src/handoff.ts");
const { WriterGate } = engineInternal;
const { RuntimeSession } = await import("../src/session.ts");

function fakeControl(navigate: (url: string) => Promise<void> = async () => {}): BrowserControl {
  const control: Partial<BrowserControl> = {
    leaseId: "lease-1",
    generation: 1,
    capability: "full",
    role: "owner",
    navigate: async (url) => {
      await navigate(url);
      return { finalUrl: url, status: 200, navMs: 1, receipt: { outcome: "ok" } } as NavigateResult;
    },
    evaluateIsolated: async <T>() => ({ url: "https://page.test/", title: "" }) as T,
    networkReceipts: () => [],
    flightTrace: () => ({ principalId: "p1" }) as ReturnType<BrowserControl["flightTrace"]>,
    close: async () => {},
  };
  return control as BrowserControl;
}

describe("batch continuation", () => {
  const steps = [
    { op: "goto", url: "https://a.test/" },
    { op: "goto", url: "https://b.test/" },
  ] as const;
  test("a recoverable failure allows the next action only when requested, retaining the failure", async () => {
    for (const stopOnError of [true, false]) {
      const visits: string[] = [];
      const session = new RuntimeSession(
        fakeControl(async (url) => {
          visits.push(url);
          if (url === steps[0].url) throw new Error("navigation failed");
        }),
      );
      try {
        const receipt = await session.run(steps, { stopOnError });
        expect(receipt.ok).toBe(false);
        expect(receipt.outcome).toBe("action_failed");
        expect(receipt.detail).toBe("navigation failed");
        expect(receipt.steps.map((step) => step.ok)).toEqual(stopOnError ? [false] : [false, true]);
        expect(visits).toEqual(stopOnError ? [steps[0].url] : steps.map((step) => step.url));
      } finally {
        await session.close();
      }
    }
  });

  test("a returned unknown navigation outcome stops just like a thrown transport failure", async () => {
    const visits: string[] = [];
    const control = fakeControl();
    control.navigate = async (url) => {
      visits.push(url);
      return {
        finalUrl: url,
        url,
        navMs: 1,
        receipt: { outcome: "action_unknown_after_dispatch", detail: "navigation_aborted" },
      } as NavigateResult;
    };
    const session = new RuntimeSession(control);
    try {
      const result = await session.run(steps, { stopOnError: false });
      expect(visits).toEqual([steps[0].url]);
      expect(result.outcome).toBe("action_unknown_after_dispatch");
      expect(result.steps[0]?.effect).toBe("unverifiable");
      expect(result.detail).toContain("navigation_aborted");
    } finally {
      await session.close();
    }
  });

  test("an uncertain write always stops the batch and replay cannot dispatch it again", async () => {
    const visits: string[] = [];
    const session = new RuntimeSession(
      fakeControl(async (url) => {
        visits.push(url);
        throw new ActionUnknownAfterDispatchError("goto", "first", "connection closed");
      }),
    );
    try {
      const options = { stopOnError: false, idempotencyKey: "once" };
      const receipt = await session.run(steps, options);
      expect(receipt.outcome).toBe("action_unknown_after_dispatch");
      expect(receipt.steps).toHaveLength(1);
      expect(receipt.steps[0]).toMatchObject({
        index: 0,
        ok: false,
        effect: "unverifiable",
        evidence: { reason: "transport_closed_after_dispatch" },
      });
      const replay = await session.run(steps, options);
      expect(replay.ok).toBe(false);
      expect(visits).toEqual([steps[0].url]);
    } finally {
      await session.close();
    }
  });
});

describe("RuntimeSession serial op queue", () => {
  test("concurrent goto calls run strictly one at a time in FIFO order", async () => {
    const log: string[] = [];
    const delays: Record<string, number> = {
      "https://a.test/": 30,
      "https://b.test/": 5,
      "https://c.test/": 0,
    };
    const session = new RuntimeSession(
      fakeControl(async (url) => {
        log.push(`start ${url}`);
        await Bun.sleep(delays[url] ?? 0);
        log.push(`end ${url}`);
      }),
    );
    await Promise.all(Object.keys(delays).map((url) => session.goto(url)));
    expect(log).toEqual([
      "start https://a.test/",
      "end https://a.test/",
      "start https://b.test/",
      "end https://b.test/",
      "start https://c.test/",
      "end https://c.test/",
    ]);
  });

  test("a failed op releases its turn for the next queued op", async () => {
    const session = new RuntimeSession(fakeControl());
    const aborted = AbortSignal.abort();
    const results = await Promise.allSettled([
      session.goto("https://a.test/", { signal: aborted }),
      session.goto("https://b.test/"),
    ]);
    expect(results[0]?.status).toBe("rejected");
    expect(results[1]).toMatchObject({ status: "fulfilled", value: { finalUrl: "https://b.test/" } });
  });

  test("queued goto rejects cleanly after session.close() without invoking control.navigate", async () => {
    const navigated: string[] = [];
    const releaseFirst = Promise.withResolvers<void>();
    const session = new RuntimeSession(
      fakeControl(async (url) => {
        navigated.push(url);
        if (url === "https://first.test/") await releaseFirst.promise;
      }),
    );

    const first = session.goto("https://first.test/");
    const second = session.goto("https://second.test/");
    const closing = session.close();
    releaseFirst.resolve();

    const [firstRes, secondRes] = await Promise.allSettled([first, second]);
    await closing;
    expect(firstRes.status).toBe("fulfilled");
    expect(secondRes.status).toBe("rejected");
    expect((secondRes as PromiseRejectedResult).reason).toMatchObject({
      message: "Runtime session is closed",
    });
    expect(navigated).toEqual(["https://first.test/"]);
    await expect(session.goto("https://third.test/")).rejects.toThrow("Runtime session is closed");
    expect(navigated).toEqual(["https://first.test/"]);
  });
});

describe("HandoffController cancel / expiry", () => {
  for (const label of ["cancelled", "expired"]) {
    test(`a ${label} handoff exits paused_for_human so later input is not controller_busy`, async () => {
      const session = new RuntimeSession(fakeControl());
      const handoff = session.handoff();
      await handoff.pause("manual");
      expect(handoff.state).toBe("paused_for_human");
      await expect(session.goto("https://during.test/")).rejects.toThrow("Session is paused for handoff");

      expect(await handoff.cancel()).toEqual({ state: "active" });
      expect(handoff.state).toBe("active");
      expect(handoff.events().map((e) => e.state)).toEqual(["paused_for_human", "active"]);
      await expect(session.goto("https://after.test/")).resolves.toMatchObject({
        finalUrl: "https://after.test/",
      });
      expect(await handoff.pause("manual")).toEqual({ state: "paused_for_human" });
      await expect(handoff.resume()).resolves.toMatchObject({ state: "resumed" });
    });
  }

  test("cancel is a no-op when not paused", async () => {
    const handoff = new HandoffController(fakeControl(), null, new WriterGate());
    expect(await handoff.cancel()).toEqual({ state: "active" });
    expect(handoff.events()).toEqual([]);
  });
});

describe("extractCdpBridge", () => {
  test("sessionId follows the active tab instead of the construction-time value", () => {
    const control = fakeControl();
    const handle = { sessionId: "tab-1" } as GuardedHandle;
    fakeHandles.set(control, handle);
    const bridge = extractCdpBridge(control);
    expect(bridge?.sessionId).toBe("tab-1");
    (handle as { sessionId: string }).sessionId = "tab-2";
    expect(bridge?.sessionId).toBe("tab-2");
  });
});

describe("trace recording", () => {
  test("act() records the options-level expect that actually ran", async () => {
    const session = new RuntimeSession(fakeControl(), { principalId: "p1" });
    const trace = session.startTraceRecording();
    const expectation = { urlContains: "/done" };
    await session.act({ op: "click", target: "#go", timeoutMs: 1 }, { expect: expectation, settle: false });
    await session.act(
      { op: "click", target: "#own", timeoutMs: 1, expect: { urlContains: "/own" } },
      { expect: expectation, settle: false },
    );
    const signed = await trace.stop();
    const steps = signed.ndjson
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .filter((entry) => entry.kind === "action")
      .map((entry) => entry.step);
    expect(steps).toEqual([
      { op: "click", target: "#go", timeoutMs: 1, expect: { urlContains: "/done" } },
      { op: "click", target: "#own", timeoutMs: 1, expect: { urlContains: "/own" } },
    ]);
  });

  test("trace.stop() waits for an in-flight navigation before finalizing", async () => {
    const releaseNav = Promise.withResolvers<void>();
    const session = new RuntimeSession(
      fakeControl(async () => {
        await releaseNav.promise;
      }),
      { principalId: "p1" },
    );
    const trace = session.startTraceRecording();
    const navPromise = session.goto("https://in-flight.test/");
    const stopPromise = trace.stop();
    let stoppedEarly = false;
    void stopPromise.then(() => {
      stoppedEarly = true;
    });
    await Bun.sleep(10);
    expect(stoppedEarly).toBe(false);

    releaseNav.resolve();
    const [, signed] = await Promise.all([navPromise, stopPromise]);
    const navEvents = signed.ndjson
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .filter((entry) => entry.kind === "navigate");
    expect(navEvents).toHaveLength(1);
    expect(navEvents[0]?.finalUrl).toBe("https://in-flight.test/");
  });

  test("run() records per-step URLs for multi-step batches so compiled replay preserves intermediate URLs", async () => {
    let currentUrl = "https://shop.test/start";
    const control = fakeControl();
    control.navigate = async (url: string) => {
      currentUrl = url;
      return {
        url,
        finalUrl: url,
        status: 200,
        navMs: 1,
        receipt: { ok: true, outcome: "ok", startedAtMs: 0, finishedAtMs: 1 },
      } as never;
    };
    const origEval = control.evaluateIsolated;
    control.evaluateIsolated = async <T>(expr: string): Promise<T> => {
      if (expr.includes("location.href")) return { url: currentUrl, title: "Test" } as T;
      return origEval.call(control, expr) as Promise<T>;
    };
    const session = new RuntimeSession(control, { principalId: "p1" });
    const trace = session.startTraceRecording();
    const batch = await session.run(
      [
        { op: "goto", url: "https://shop.test/step-a" },
        { op: "goto", url: "https://shop.test/step-b" },
      ],
      { settle: false },
    );
    expect(batch.ok).toBe(true);
    expect(batch.steps.map((s) => s.url)).toEqual(["https://shop.test/step-a", "https://shop.test/step-b"]);
    const signed = await trace.stop();
    const actions = signed.ndjson
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .filter((entry) => entry.kind === "action");
    expect(actions.map((a) => a.urlAfter)).toEqual(["https://shop.test/step-a", "https://shop.test/step-b"]);
    expect(actions.map((a) => a.step)).toEqual([
      { op: "goto", url: "https://shop.test/step-a" },
      { op: "goto", url: "https://shop.test/step-b" },
    ]);
  });
});

describe("one-shot dialog expiry", () => {
  function dialogSession() {
    const policies: unknown[] = [];
    const gate = Promise.withResolvers<void>();
    const control = fakeControl(() => gate.promise);
    control.setDialogPolicy = (policy) => policies.push(policy);
    return { session: new RuntimeSession(control), policies, release: () => gate.resolve() };
  }

  test("expires only the armed generation, never a persistent or newer queued policy", async () => {
    const { session, policies, release } = dialogSession();
    try {
      await session.setDialogPolicy({ accept: true, once: true });
      const first = session.armedOneShotDialogGen();
      expect(first).not.toBeNull();
      await session.setDialogPolicy({ accept: true });
      expect(session.armedOneShotDialogGen()).toBeNull();
      await session.expireOneShotDialog(first as number);
      expect(policies).not.toContain("dismiss");

      await session.setDialogPolicy({ accept: true, once: true });
      const armed = session.armedOneShotDialogGen() as number;
      const busy = session.goto("https://slow.test/");
      const newer = session.setDialogPolicy({ accept: true, once: true });
      const expired = session.expireOneShotDialog(armed);
      release();
      await Promise.all([busy, newer, expired]);
      const latest = session.armedOneShotDialogGen();
      expect(latest).toBeGreaterThan(armed);
      expect(policies).not.toContain("dismiss");

      await session.expireOneShotDialog(latest as number);
      expect(session.armedOneShotDialogGen()).toBeNull();
      expect(policies.at(-1)).toBe("dismiss");
    } finally {
      await session.close();
    }
  });
});
