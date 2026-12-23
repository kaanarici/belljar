// SPDX-License-Identifier: Apache-2.0
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import type { ActionStep, ActReceipt } from "@belljar/contracts";
import { LocalLeaseProvider } from "@belljar/engine";
import { compileTrace, parseAndVerifyTrace, RuntimeSession } from "../src/index.ts";
import { servePointerPages } from "./pointer-pages.ts";

const site = servePointerPages();
const provider = new LocalLeaseProvider({ warmPoolSize: 0, maxConcurrent: 2 });
let session: RuntimeSession;

beforeAll(async () => {
  const lease = provider.acquire({
    principalId: "pointer",
    renderProfile: { mode: "headless-new", viewport: { width: 1000, height: 700 } },
    egressPolicy: { allowLoopbackOrigins: [site.origin, site.otherOrigin] },
    deadlineMs: Date.now() + 240_000,
  });
  session = new RuntimeSession((await lease.ready).control);
}, 60_000);
afterAll(async () => {
  await session?.close();
  await provider.close();
  site.stop();
  expect(provider.liveTrackedPids).toEqual([]);
});

const page = async <T = string>(fn: string) => (await session.act({ op: "eval", fn })).value as T;
const on = async (path: string, step: ActionStep): Promise<ActReceipt> => {
  await session.goto(site.origin + path);
  return session.act(step);
};
const columns = () =>
  page(
    `() => ["todo", "done", "locked"].map((id) => [...document.getElementById(id)?.children ?? []].map((li) => li.id).join("")).join("|")`,
  );
const middleOf = (selector: string) =>
  page<{ x: number; y: number }>(
    `() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }; }`,
  );

describe("drag", () => {
  for (const [path, how] of [
    ["/carried", "that the browser carries"],
    ["/followed", "that follows the mouse"],
    ["/held", "that has to be held first"],
  ] as const) {
    test(`a card ${how} moves, and one that is not taken is not confirmed`, async () => {
      const moved = await on(path, { op: "drag", target: "#a", to: "#done" });
      expect(moved).toMatchObject({ ok: true, effect: "confirmed", target: "#a -> #done" });
      expect(await columns()).toBe("b|ca|d");
      const kept = await on(path, { op: "drag", target: "#a", to: "#locked" });
      expect(kept).toMatchObject({ effect: "suspected_noop", evidence: { domMutated: false } });
      expect(await columns()).toBe("ab|c|d");
    }, 30_000);
  }

  test("from a point to a point, which says what was there", async () => {
    await session.goto(`${site.origin}/followed`);
    const [target, to] = [await middleOf("#b"), await middleOf("#done")];
    const receipt = await session.act({ op: "drag", target, to });
    expect(receipt.effect).toBe("confirmed");
    expect(receipt.evidence.hit).toBe('li#b "Review" -> ul#done "PlanEdit"');
    expect(await columns()).toBe("a|cb|d");
  }, 30_000);

  test("by role and name, both ends", async () => {
    const volume = { role: "slider", name: "Volume" };
    const receipt = await on("/slider", {
      op: "drag",
      target: volume,
      to: { role: "slider", name: "Brightness" },
    });
    expect(receipt).toMatchObject({
      effect: "confirmed",
      target: 'slider "Volume" -> slider "Brightness"',
    });
    expect(Number(await page(`() => document.getElementById("thumb").ariaValueNow`))).toBeGreaterThan(30);
  }, 30_000);

  test("a slider of the browser and one of the page", async () => {
    await session.goto(`${site.origin}/slider`);
    expect((await session.act({ op: "drag", target: "#thumb", to: "#track" })).effect).toBe("confirmed");
    const { y } = await middleOf("#range");
    const receipt = await session.act({ op: "drag", target: "#range", to: { x: 380, y } });
    expect(receipt.effect).toBe("confirmed");
    expect(Number(receipt.evidence.valueReadback)).toBeGreaterThan(70);
  }, 30_000);

  test("a line on a canvas is seen, and that nothing was drawn too", async () => {
    const line = { op: "drag", target: { x: 50, y: 50 }, to: { x: 300, y: 200 } } as const;
    const drawn = await on("/canvas", line);
    expect(drawn).toMatchObject({ effect: "confirmed", evidence: { hit: "canvas#pad -> canvas#pad" } });
    expect((await on("/canvas?dry#dry", line)).effect).toBe("suspected_noop");
  }, 30_000);

  test("across the page, and inside a frame", async () => {
    expect((await on("/far", { op: "drag", target: "#a", to: "#far" })).effect).toBe("confirmed");
    expect(await page(`() => document.getElementById("far").children.length`)).toBe(1 as never);
    expect((await on("/frame", { op: "drag", target: "#a", to: "#done" })).effect).toBe("confirmed");
  }, 30_000);

  test("in a frame of another site: seen by a ref, and by a point nobody claims to know", async () => {
    await session.goto(`${site.origin}/other-site`);
    const page = await session.snapshot();
    const ref = (name: string) => page.find({ role: "slider", name })?.ref ?? "";
    const seen = await session.act({ op: "drag", target: ref("Volume"), to: ref("Brightness") });
    expect(seen.effect).toBe("confirmed");
    const { x, y } = await middleOf("iframe");
    for (const step of [
      { op: "drag", target: { x, y }, to: { x: x + 50, y } },
      { op: "scroll", target: { x, y }, deltaY: 50 },
    ] as const) {
      const { effect, evidence } = await session.act(step);
      expect([effect, evidence.reason]).toEqual(["unverifiable", "in_frame_of_another_site"]);
    }
  }, 30_000);

  test("on a page that still loads, only the card itself counts", async () => {
    for (const [to, effect] of [
      ["#done", "confirmed"],
      ["#locked", "suspected_noop"],
    ] as const) {
      await session.goto(`${site.origin}/loading`, { waitUntil: "domcontentloaded" });
      expect((await session.act({ op: "drag", target: "#b", to })).effect).toBe(effect);
    }
  }, 30_000);

  test("what the server takes back is not confirmed", async () => {
    const { effect, evidence } = await on("/refused-later", { op: "drag", target: "#a", to: "#done" });
    expect(effect).not.toBe("confirmed");
    expect(evidence.serverRejected?.status).toBe(409);
    expect(await columns()).toBe("ab|c|d");
  }, 30_000);

  test("a place that is covered, not there or outside is refused before anything is touched", async () => {
    const refused = async (to: ActionStep & { op: "drag" }) => {
      const receipt = await on("/covered", to);
      expect(receipt).toMatchObject({ ok: false, effect: "refused" });
      expect(await columns()).toBe("ab|c|d");
      return [receipt.evidence.reason, receipt.error];
    };
    const drag = { op: "drag", target: "#a", timeoutMs: 200 } as const;
    expect(await refused({ ...drag, to: "#done" })).toEqual([
      "target_occluded",
      "Target occluded by div#veil",
    ]);
    expect((await refused({ ...drag, to: { name: "Nowhere" } }))[0]).toBe("target_not_found");
    expect((await refused({ ...drag, to: { x: 5_000, y: 5 } }))[1]).toStartWith(
      "There is nothing at 5000,5: the window is",
    );
  }, 30_000);

  test("a place that goes away meanwhile: it says so and lets go", async () => {
    const receipt = await on("/leaving", { op: "drag", target: "#a", to: "#done" });
    expect(receipt).toMatchObject({ effect: "refused", evidence: { reason: "node_detached" } });
    // It is back where it was, and does not follow the mouse any more.
    await session.act({ op: "hover", target: { x: 500, y: 300 } });
    expect(await page(`() => document.getElementById("a").style.transform`)).toBe("none");
    expect(await columns()).toBe("ab||d");
  }, 30_000);
});

describe("click", () => {
  test("right, on a menu of the page, on one that alerts, and on nothing", async () => {
    const menu = await on("/clicks", { op: "click", target: "#spot", button: "right" });
    expect(menu.effect).toBe("confirmed");
    expect(await page<boolean>(`() => document.getElementById("menu").hidden`)).toBe(false);
    const alerting = await session.act({ op: "click", target: "#alerting", button: "right" });
    expect(alerting.effect).toBe("confirmed");
    expect(alerting.dialogs?.[0]?.message).toBe("You selected a context menu");
    expect((await session.act({ op: "click", target: "#plain", button: "right" })).effect).toBe(
      "suspected_noop",
    );
  }, 30_000);

  test("double, on a cell and on a canvas", async () => {
    expect((await on("/clicks", { op: "click", target: "#cell", count: 2 })).effect).toBe("confirmed");
    expect(await page<number>(`() => document.querySelectorAll("#cell input").length`)).toBe(1);
    expect((await on("/canvas", { op: "click", target: "#pad", count: 2 })).effect).toBe("confirmed");
    expect((await on("/canvas", { op: "click", target: "#pad" })).effect).toBe("unverifiable");
  }, 30_000);

  test("with keys held: a range, one more, and a link in a tab of its own", async () => {
    const pressed = () =>
      page(`() => [...document.querySelectorAll("#rows button")].map((b) => b.ariaPressed).join()`);
    await on("/clicks", { op: "click", target: { name: "One" } });
    await session.act({ op: "click", target: { name: "Three" }, modifiers: ["Shift"] });
    expect(await pressed()).toBe("true,true,true");
    await session.act({ op: "click", target: { name: "One" } });
    await session.act({ op: "click", target: { name: "Three" }, modifiers: ["Meta"] });
    expect(await pressed()).toBe("true,false,true");
    for (const how of [{ modifiers: ["ControlOrMeta"] }, { button: "middle" }] as const) {
      const { effect, openedTab } = await session.act({
        op: "click",
        target: "#link",
        ...how,
      } as ActionStep);
      expect(effect).toBe("confirmed");
      expect(openedTab?.url).toContain("/clicks?tab");
      await session.closeTab(openedTab?.targetId ?? "");
    }
  }, 30_000);

  test("at a point it says what it hit, and refuses what cannot be hit", async () => {
    await session.goto(`${site.origin}/clicks`);
    const two = await session.act({ op: "click", target: await middleOf("#rows button:nth-child(2)") });
    expect(two).toMatchObject({ effect: "confirmed", evidence: { hit: 'button "Two"' } });
    const plain = await session.act({ op: "click", target: await middleOf("#plain") });
    expect(plain).toMatchObject({
      effect: "suspected_noop",
      evidence: { hit: 'p#plain "Nothing listens here"' },
    });
    const off = await session.act({ op: "click", target: await middleOf("#off") });
    expect(off).toMatchObject({ effect: "refused", evidence: { reason: "target_disabled" } });
    const outside = await session.act({ op: "click", target: { x: 5_000, y: 10 } });
    expect(outside).toMatchObject({ effect: "refused", evidence: { reason: "target_not_found" } });
  }, 30_000);
});

test("typing goes to what has the focus, and keys can be held together", async () => {
  await on("/clicks", { op: "click", target: "#field" });
  await session.act({ op: "press", key: "ControlOrMeta+a" });
  const typed = await session.act({ op: "type", text: "Bye" });
  expect(typed).toMatchObject({ effect: "confirmed", evidence: { valueReadback: "Bye" } });
  await session.act({ op: "press", key: "Shift+Tab" });
  expect(await page(`() => document.activeElement.id`)).toBe("link");
  const wrong = await session.act({ op: "press", key: "Ctrl+a" });
  expect(wrong).toMatchObject({ effect: "refused", evidence: { reason: "unknown_key" } });
}, 30_000);

test("several choices at once, all or none", async () => {
  const chosen = () =>
    page(`() => [...document.getElementById("many").selectedOptions].map((o) => o.text).join()`);
  const both = await on("/lists", { op: "select", target: "#many", value: ["Ham", "c"] });
  expect(both).toMatchObject({ effect: "confirmed", value: ["Ham", "c"] });
  expect(await chosen()).toBe("Ham,Cheese");
  for (const [value, why] of [
    [["Olives", "Tuna"], 'option not found: Tuna; there is "Ham", "Cheese", "Olives", "Truffle"'],
    [["Olives", "Truffle"], "option is disabled: Truffle"],
  ] as const) {
    const { effect, error } = await session.act({ op: "select", target: "#many", value: [...value] });
    expect([effect, error]).toEqual(["refused", why]);
  }
  expect(await chosen()).toBe("Ham,Cheese");
  await session.act({ op: "select", target: "#many", value: [] });
  expect(await chosen()).toBe("");
  const two = await session.act({ op: "select", target: "#one", value: ["s", "l"] });
  expect(two.error).toBe("this <select> takes one choice, not 2");
}, 30_000);

test("scrolls sideways, and at a point whatever is there", async () => {
  const wide = await on("/lists", { op: "scroll", target: "#wide", deltaX: 300 });
  expect(wide).toMatchObject({ effect: "confirmed", value: { scrollLeft: 300 } });
  await session.act({ op: "scroll", target: await middleOf("#wide"), deltaY: 200 });
  expect(await page<number[]>(`() => [document.getElementById("wide").scrollTop, scrollY]`)).toEqual([
    200, 0,
  ]);
  const map = await session.act({ op: "scroll", target: await middleOf("#map"), deltaY: -100 });
  expect(map.effect).toBe("confirmed");
  expect(await page(`() => document.getElementById("map").textContent`)).toBe("2");
}, 30_000);

test("reloads the page, but never sends a form again", async () => {
  await session.goto(`${site.origin}/count`);
  const count = () => page(`() => document.getElementById("n").textContent`);
  const before = await count();
  const { effect, value } = await session.act({ op: "reload" });
  expect({ effect, value }).toMatchObject({ effect: "confirmed", value: { status: 200 } });
  expect(await count()).not.toBe(before);
  await on("/order", { op: "click", target: "button" });
  const again = await session.act({ op: "reload" });
  expect(again).toMatchObject({ effect: "refused", evidence: { reason: "would_repeat_request" } });
  expect(site.posts()).toBe(1);
}, 30_000);

test("a point in a screenshot is that point on the page, also on a screen with two pixels for each", async () => {
  const sharp = provider.acquire({
    principalId: "pointer",
    renderProfile: { mode: "headless-new", viewport: { width: 1000, height: 700, deviceScaleFactor: 2 } },
    egressPolicy: { allowLoopbackOrigins: [site.origin] },
    deadlineMs: Date.now() + 60_000,
  });
  const { control } = await sharp.ready;
  await control.navigate(`${site.origin}/far`);
  await control.evaluateIsolated("scrollTo(0, 400)");
  const png = Buffer.from(await control.screenshot());
  const size = await control.evaluateIsolated<number[]>("[innerWidth, innerHeight, devicePixelRatio]");
  expect([png.readUInt32BE(16), png.readUInt32BE(20), 2]).toEqual(size);
  await sharp.end("completed");
}, 30_000);

test("a recorded drag finds both ends again by role and name", async () => {
  await session.goto(`${site.origin}/slider`);
  const recording = session.startTraceRecording({ traceId: "drag" });
  await session.goto(`${site.origin}/slider`);
  await session.act({ op: "drag", target: { name: "Volume" }, to: { name: "Brightness" } });
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const pem = { type: "pkcs8", format: "pem" } as const;
  const { ndjson } = await recording.stop(privateKey.export(pem) as string);
  const workflow = compileTrace(
    parseAndVerifyTrace(ndjson, publicKey.export({ ...pem, type: "spki" }) as string),
  );
  expect(workflow.steps[1]).toMatchObject({
    targetDescriptor: { role: "slider", name: "Volume" },
    toDescriptor: { role: "slider", name: "Brightness" },
  });
  await session.goto(`${site.origin}/clicks`);
  await workflow.run({ session, egressPolicy: { allowLoopbackOrigins: [site.origin] } });
  expect(Number(await page(`() => document.getElementById("thumb").ariaValueNow`))).toBeGreaterThan(30);
}, 30_000);

test("goto another place of the same page does not wait for a page to load", async () => {
  await session.goto(`${site.origin}/clicks`);
  const { receipt } = await session.goto(`${site.origin}/clicks#log`, { timeoutMs: 3_000 });
  expect(receipt.outcome).toBe("ok");
}, 30_000);
