// SPDX-License-Identifier: Apache-2.0
// One session is one browser: what is asked of it runs one at a time, in order, and nothing runs twice.
import { afterEach, describe, expect, test } from "bun:test";
import { ActionUnknownAfterDispatchError, LeaseExpiredError, type NavigateResult } from "@belljar/contracts";
import { CdpConnectionClosedError } from "@belljar/engine";
import { FakeChrome, until } from "../../engine/test/fake-chrome.ts";
import { HandoffController } from "../src/handoff.ts";
import { RuntimeSession, type RuntimeSessionOptions } from "../src/session.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

/** A session whose pages load as `load` says. On its pages no element is ever found. */
async function open(load: (url: string) => unknown = () => {}, options: RuntimeSessionOptions = {}) {
  const chrome = new FakeChrome();
  let url = "https://page.test/";
  chrome.page = (op) => {
    if (op === "target") return { ok: false, reason: "target_not_found", detail: "nothing there" };
    return { url, title: "" };
  };
  const control = await chrome.control();
  const visits: string[] = [];
  control.navigate = async (to) => {
    visits.push(to);
    const other = await load(to);
    url = to;
    const receipt = { outcome: "ok" } as NavigateResult["receipt"];
    return { url: to, finalUrl: to, status: 200, navMs: 1, receipt, ...Object(other) };
  };
  const session = new RuntimeSession(control, options);
  cleanups.push(() => session.close());
  return { chrome, control, session, visits };
}
const recorded = ({ ndjson }: { ndjson: string }, kind: string) =>
  ndjson
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .filter((entry) => entry.kind === kind);

const [A, B] = ["https://a.test/", "https://b.test/"] as const;
const STEPS = [
  { op: "goto", url: A },
  { op: "goto", url: B },
] as const;

describe("a batch", () => {
  test("goes on after a failure only when asked to, and still reports the failure", async () => {
    for (const stopOnError of [true, false]) {
      const { session, visits } = await open(async (url) => {
        if (url === A) throw new Error("navigation failed");
      });
      const receipt = await session.run(STEPS, { stopOnError });
      expect(receipt).toMatchObject({ ok: false, outcome: "action_failed", detail: "navigation failed" });
      expect(receipt.steps.map((step) => step.ok)).toEqual(stopOnError ? [false] : [false, true]);
      expect(visits).toEqual(stopOnError ? [A] : [A, B]);
    }
  });

  test("never goes on after a step that may or may not have happened, nor repeats it", async () => {
    const returned = { receipt: { outcome: "action_unknown_after_dispatch", detail: "navigation_aborted" } };
    const thrown = [
      new ActionUnknownAfterDispatchError("goto", "first", "connection closed"),
      new CdpConnectionClosedError(),
      new LeaseExpiredError("lease-1", Date.now()),
    ];
    const loads = [
      async () => returned as NavigateResult,
      ...thrown.map((error) => () => Promise.reject(error)),
    ];
    for (const load of loads) {
      const { session, visits } = await open(load);
      const options = { stopOnError: false, idempotencyKey: "once" };
      const receipt = await session.run(STEPS, options);
      expect(receipt.outcome).toBe("action_unknown_after_dispatch");
      expect(receipt.steps).toHaveLength(1);
      expect(receipt.steps[0]).toMatchObject({ ok: false, effect: "unverifiable" });
      expect((await session.run(STEPS, options)).ok).toBe(false);
      expect(visits).toEqual([A]);
    }
  });

  test("does not take a page's own words for a lost browser", async () => {
    const { session, visits } = await open(async (url) => {
      if (url === A) throw new Error("CDP connection closed by user script");
    });
    const receipt = await session.run(STEPS, { stopOnError: false });
    expect(receipt).toMatchObject({ outcome: "action_failed", steps: [{ effect: "refused" }, { ok: true }] });
    expect(visits).toEqual([A, B]);
  });

  test("ends between two steps when its caller gives up", async () => {
    const caller = new AbortController();
    const { session, visits } = await open(async () => caller.abort());
    const receipt = await session.run(STEPS, { signal: caller.signal });
    expect(receipt).toMatchObject({ ok: false, outcome: "action_failed", detail: "action_aborted" });
    expect(receipt.steps).toHaveLength(1);
    expect(visits).toEqual([A]);
  });
});

describe("an action with a key", () => {
  test("happens once, also when both ask at the same time or name its fields in another order", async () => {
    const { session, visits } = await open(() => Bun.sleep(5));
    const options = { idempotencyKey: "order-1" };
    const [first, second] = await Promise.all([
      session.act({ op: "goto", url: A }, options),
      session.act({ url: A, op: "goto" }, options),
    ]);
    expect(visits).toEqual([A]);
    expect([first.idempotentReplay, second.idempotentReplay]).toEqual([false, true]);
    expect(second.actionId).toBe(first.actionId);
    const other = await session.act({ op: "goto", url: B }, options);
    expect(other).toMatchObject({ ok: false, evidence: { reason: "idempotency_conflict" } });
    expect(visits).toEqual([A]);
  });

  test("is remembered among the last 512, and always while it still runs", async () => {
    const release = Promise.withResolvers<void>();
    const { session, visits } = await open((url) =>
      url.endsWith("/0") ? release.promise : Promise.resolve(),
    );
    const go = (i: number) =>
      session.act({ op: "goto", url: `https://a.test/${i}` }, { idempotencyKey: `k${i}` });
    const all = Array.from({ length: 514 }, (_, i) => go(i));
    const again = go(0);
    release.resolve();
    await Promise.all(all);
    expect((await again).idempotentReplay).toBe(true);
    expect(visits).toHaveLength(514);
    // Two have been forgotten by now.
    expect((await go(2)).idempotentReplay).toBe(true);
    expect((await go(1)).idempotentReplay).toBe(false);
    expect(visits).toHaveLength(515);
  });
});

describe("turns", () => {
  test("what is asked at once runs one after another, in order", async () => {
    const log: string[] = [];
    const delays: Record<string, number> = {
      "https://a.test/": 30,
      "https://b.test/": 5,
      "https://c.test/": 0,
    };
    const { session } = await open(async (url) => {
      log.push(`start ${url}`);
      await Bun.sleep(delays[url] ?? 0);
      log.push(`end ${url}`);
    });
    await Promise.all(Object.keys(delays).map((url) => session.goto(url)));
    expect(log).toEqual(Object.keys(delays).flatMap((url) => [`start ${url}`, `end ${url}`]));
  });

  test("one that fails lets the next one run", async () => {
    const { session } = await open();
    const results = await Promise.allSettled([
      session.goto(A, { signal: AbortSignal.abort() }),
      session.goto(B),
    ]);
    expect(results.map(({ status }) => status)).toEqual(["rejected", "fulfilled"]);
  });

  test("one that still waits when the session closes never runs", async () => {
    const release = Promise.withResolvers<void>();
    const { session, visits } = await open((url) => (url === A ? release.promise : Promise.resolve()));
    const [first, second] = [session.goto(A), session.goto(B)];
    const closing = session.close();
    release.resolve();
    const [, refused] = await Promise.allSettled([first, second]);
    await closing;
    expect(refused).toMatchObject({ status: "rejected", reason: { code: "lease_expired" } });
    await expect(session.goto("https://c.test/")).rejects.toThrow("lease_ended");
    expect(visits).toEqual([A]);
  });
});

describe("a pause for a person", () => {
  test("holds the agent back until it is over, and a canceled one leaves nothing behind", async () => {
    const { session } = await open();
    const handoff = session.handoff();
    await handoff.pause("manual");
    expect(handoff.state).toBe("paused_for_human");
    await expect(session.goto(A)).rejects.toThrow("Session is paused for handoff");
    expect(await handoff.cancel()).toEqual({ state: "active" });
    expect(handoff.events().map((e) => e.state)).toEqual(["paused_for_human", "active"]);
    await expect(session.goto(B)).resolves.toMatchObject({ finalUrl: B });
    expect(await handoff.pause("manual")).toEqual({ state: "paused_for_human" });
    await expect(handoff.resume()).resolves.toMatchObject({ state: "resumed" });
  });

  test("an agent that has not seen what the person did yields before it sends anything", async () => {
    const { chrome, session } = await open();
    const { humanInteractionSeq: seen } = await session.dispatchHumanInput(
      { type: "type", text: "x" },
      { id: "ada" },
    );
    await session.takeBack({ reviewed: true });
    chrome.asked.length = 0;
    const press = { op: "press", key: "Enter" } as const;
    const late = await session.act(press, { expectedHumanInteractionSeq: seen - 1 });
    expect(late).toMatchObject({ effect: "refused", evidence: { reason: "human_activity_yield" } });
    expect(chrome.of("Input.dispatchKeyEvent")).toEqual([]);
    await session.act(press, { expectedHumanInteractionSeq: seen, settle: false });
    expect(chrome.of("Input.dispatchKeyEvent")).toHaveLength(2);
  });

  test("a stop lets a key that is down come up again, and nothing after it", async () => {
    const { chrome, session } = await open();
    const field = { ok: true, rerenderSurvived: false, cx: 5, cy: 5, width: 9, height: 9, pre: {} };
    chrome.page = (op) => (op === "target" ? field : { url: A, title: "" });
    chrome.hold("Input.dispatchKeyEvent");
    const typing = session.act({ op: "type", target: "#name", text: "ab" }, { settle: false });
    await chrome.heldBack("Input.dispatchKeyEvent");
    session.writers.stop();
    await chrome.releaseAll("Input.dispatchKeyEvent");
    expect(await typing).toMatchObject({ ok: false, evidence: { reason: "controller_busy" } });
    const sent = chrome.of("Input.dispatchKeyEvent").map(({ params }) => [params.type, params.key]);
    expect(sent).toEqual([
      ["keyDown", "a"],
      ["keyUp", "a"],
    ]);
  });

  test("a stop ends a mouse on its way, before it clicks", async () => {
    const { chrome, session } = await open(undefined, { humanize: { speed: 4, seed: 7 } });
    const button = { ok: true, rerenderSurvived: false, cx: 900, cy: 600, width: 90, height: 30, pre: {} };
    chrome.page = (op) => (op === "target" ? button : { url: A, title: "" });
    const clicking = session.act({ op: "click", target: "#buy" }, { settle: false });
    await until(() => chrome.of("Input.dispatchMouseEvent").length > 2, "the mouse to move");
    session.writers.stop();
    const sent = chrome.of("Input.dispatchMouseEvent").length;
    expect(await clicking).toMatchObject({ ok: false, evidence: { reason: "controller_busy" } });
    const all = chrome.of("Input.dispatchMouseEvent");
    expect(all.length).toBeLessThanOrEqual(sent + 1);
    expect(all.every(({ params }) => params.type === "mouseMoved")).toBe(true);
  });

  test("canceling none changes nothing", async () => {
    const handoff = new HandoffController((await open()).control);
    expect(await handoff.cancel()).toEqual({ state: "active" });
    expect(handoff.events()).toEqual([]);
  });
});

describe("a recording", () => {
  test("has what a step really expected, wherever that was said", async () => {
    const { session } = await open();
    const trace = session.startTraceRecording();
    const options = { expect: { urlContains: "/done" }, settle: false };
    const go = { op: "click", target: "#go", timeoutMs: 1 } as const;
    const own = { op: "click", target: "#own", timeoutMs: 1, expect: { urlContains: "/own" } } as const;
    await session.act(go, options);
    await session.act(own, options);
    const steps = recorded(await trace.stop(), "action").map((entry) => entry.step);
    expect(steps).toEqual([{ ...go, expect: options.expect }, own]);
  });

  test("ends after the navigation that is still under way", async () => {
    const release = Promise.withResolvers<void>();
    const { session } = await open(() => release.promise);
    const trace = session.startTraceRecording();
    const going = session.goto(A);
    let isStopped = false;
    const stopping = trace.stop().finally(() => {
      isStopped = true;
    });
    await Bun.sleep(10);
    expect(isStopped).toBe(false);
    release.resolve();
    const [, signed] = await Promise.all([going, stopping]);
    expect(recorded(signed, "navigate").map((entry) => entry.finalUrl)).toEqual([A]);
  });

  test("has the address after each step of a batch", async () => {
    const { session } = await open();
    const trace = session.startTraceRecording();
    const batch = await session.run(STEPS, { settle: false });
    expect(batch.steps.map((step) => step.url)).toEqual([A, B]);
    const actions = recorded(await trace.stop(), "action");
    expect(actions.map((entry) => entry.urlAfter)).toEqual([A, B]);
    expect(actions.map((entry) => entry.step)).toEqual([...STEPS]);
  });
});

test("dropping an unused one-time dialog answer leaves a lasting one, and one that was set since", async () => {
  const release = Promise.withResolvers<void>();
  const { session, control } = await open(() => release.promise);
  const accepts = () => JSON.stringify(control.dialogs.policy);
  const dismissing = accepts();
  await session.setDialogPolicy({ accept: true });
  const accepting = accepts();
  expect(accepting).not.toBe(dismissing);
  await session.dropOneShotDialog();
  expect(accepts()).toBe(accepting);

  const slow = session.goto(A);
  const once = session.setDialogPolicy({ accept: true, once: true });
  release.resolve();
  await Promise.all([slow, once]);
  expect(accepts()).not.toBe(dismissing);
  await session.dropOneShotDialog();
  expect(accepts()).toBe(dismissing);
});
