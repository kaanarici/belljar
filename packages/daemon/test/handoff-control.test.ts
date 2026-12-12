import { expect, test } from "bun:test";
import type { BrowserControl, OpRequest } from "@belljar/contracts";
import { RuntimeSession } from "@belljar/runtime";
import { LeaseOpLane } from "../src/ops.ts";

function fixture() {
  let navigations = 0;
  const control = {
    leaseId: "test",
    generation: 1,
    role: "owner",
    capability: "full",
    async navigate(url: string) {
      navigations++;
      return { finalUrl: url, receipt: { outcome: "success" } };
    },
  } as unknown as BrowserControl;
  const runtime = new RuntimeSession(control);
  const lane = new LeaseOpLane();
  const dispatch = (request: OpRequest) =>
    lane.dispatch({
      runtime,
      request,
      generation: 1,
      grantId: "test",
      capability: "full",
      assertAuthorized() {},
    });
  return { runtime, dispatch, navigations: () => navigations };
}

test("pause requires no document, blocks input before the first human event, and resumes once", async () => {
  const { runtime, navigations } = fixture();
  const handoff = runtime.handoff();
  expect(await handoff.pause()).toEqual({ state: "paused_for_human" });
  await handoff.pause();
  expect(handoff.events()).toHaveLength(1);
  await expect(runtime.goto("about:blank")).rejects.toMatchObject({ reason: "controller_busy" });
  await expect(runtime.openTab()).rejects.toMatchObject({ reason: "controller_busy" });
  await expect(runtime.act({ op: "click", target: "@e1" }, { throwOnRefusal: true })).rejects.toMatchObject({
    reason: "controller_busy",
  });
  expect(navigations()).toBe(0);
  await handoff.resume();
  await expect(handoff.resume()).rejects.toThrow();
  await runtime.goto("about:blank");
  expect(navigations()).toBe(1);
});

test("daemon enforces the same pause across calls and never returns storage in a pause reply", async () => {
  const { dispatch, navigations } = fixture();
  const pause = await dispatch({ op: "handoffPause", args: { reason: "manual" } });
  expect(pause.value).toEqual({ state: "paused_for_human" });
  expect(pause.meta.handoffState).toBe("paused_for_human");
  const step = { op: "click", target: "@e1" } as const;
  const refused = { ok: false, effect: "refused", evidence: { reason: "controller_busy" } };
  expect((await dispatch({ op: "act", args: { step } })).value).toMatchObject(refused);
  expect((await dispatch({ op: "run", args: { steps: [step] } })).value).toMatchObject({
    ...refused,
    steps: [],
  });
  await expect(dispatch({ op: "goto", args: { url: "about:blank" } })).rejects.toMatchObject({ status: 409 });
  expect(navigations()).toBe(0);
  await expect(dispatch({ op: "controlEvaluateIsolated", args: { expression: "1" } })).rejects.toMatchObject({
    status: 409,
  });
  const resume = await dispatch({ op: "handoffResume", args: {} });
  expect(resume.meta.handoffState).toBe("active");
  await dispatch({ op: "goto", args: { url: "about:blank" } });
  expect(navigations()).toBe(1);
});

test("handoff cannot split a navigation, and a failed restore stays paused", async () => {
  const { runtime } = fixture();
  const handoff = runtime.handoff();
  const navigation = runtime.goto("about:blank");
  await expect(handoff.pause()).rejects.toMatchObject({ reason: "controller_busy" });
  await navigation;
  await handoff.pause();
  await expect(
    handoff.resume({
      origin: "null",
      url: "about:blank",
      exportedAtMs: 1,
      cookies: [],
      localStorage: {},
      sessionStorage: {},
    }),
  ).rejects.toThrow();
  expect(handoff.state).toBe("paused_for_human");
  await handoff.resume();
  expect(handoff.state).toBe("active");
});
