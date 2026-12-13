// SPDX-License-Identifier: Apache-2.0
import { describe, expect, mock, test } from "bun:test";
import type { BrowserControl, NavigateResult } from "@belljar/contracts";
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
      expect(() => handoff.beginInput()).toThrow("Session is paused for handoff");

      expect(await handoff.cancel()).toEqual({ state: "active" });
      expect(handoff.state).toBe("active");
      expect(handoff.events().map((e) => e.state)).toEqual(["paused_for_human", "active"]);
      await expect(session.goto("https://after.test/")).resolves.toMatchObject({
        finalUrl: "https://after.test/",
      });
      expect(await handoff.pause("manual")).toEqual({ state: "paused_for_human" });
      await expect(handoff.resume()).resolves.toEqual({ state: "resumed" });
    });
  }

  test("cancel is a no-op when not paused", async () => {
    const handoff = new HandoffController(fakeControl(), null);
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
});
