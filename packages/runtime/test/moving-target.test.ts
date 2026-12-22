// SPDX-License-Identifier: Apache-2.0
// Pages that move or change while a click is on its way. The website's own log decides what was clicked.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { BrowserControl, HumanizeOptions } from "@belljar/contracts";
import { LocalLeaseProvider } from "@belljar/engine";
import { getGuardedControlBridge } from "@belljar/engine/internal";
import { RuntimeSession } from "../src/index.ts";

const PAGE = `<!doctype html><title>Inbox</title>
<style>body{margin:20px;font:16px sans-serif}li{list-style:none;height:40px}span,time{display:inline-block;width:160px}</style>
<ul id=l></ul><button id=follow style="position:fixed;left:600px;top:300px">Following</button>
<input aria-label=Note style="position:fixed;left:600px;top:400px"><script>
const how = location.pathname.slice(1), l = document.getElementById("l"), follow = document.getElementById("follow");
let rows = ["Ada lunch", "Bob invoice", "Cy parcel", "Dee offsite"];
const say = (what) => fetch("/log", { method: "POST", body: what });
const add = (name, first) => {
  const li = document.createElement("li");
  li.innerHTML = "<span></span> <time>10:4" + l.children.length + "</time> <button>Delete</button>";
  const [who, time, b] = li.children;
  who.textContent = name;
  b.onclick = () => how !== "stepper" && say(who.textContent);
  if (how === "hold") b.onpointerdown = () => setTimeout(redraw, 15);
  if (how === "reacts") b.onpointerdown = () => { who.textContent += " (deleting)"; b.textContent = "Deleting"; };
  if (how === "stepper") b.onpointerdown = () => say("add " + name).then(() => { time.textContent = "2"; });
  if (how === "hover") li.onmouseenter = () => { time.textContent = "Archive"; };
  if (how === "ticking") setInterval(() => { time.textContent = String(performance.now() | 0); }, 60);
  first ? l.prepend(li) : l.append(li);
};
rows.forEach((name) => add(name));
const redraw = () => {
  rows = ["New mail", ...rows].slice(0, 4);
  rows.forEach((name, i) => (l.children[i].firstChild.textContent = name));
};
follow.onmouseenter = () => { follow.textContent = "Unfollow"; };
follow.onclick = () => say(follow.textContent);
if (how === "reuse") l.addEventListener("mousemove", redraw, { once: true });
if (how === "shift") l.addEventListener("mousemove", () => add("New mail", true), { once: true });
if (how === "offline") setInterval(() => fetch("http://127.0.0.1:9/").catch(() => {}), 20);
if (how === "offline") l.addEventListener("mousemove", redraw, { once: true });
</script>`;

let clicked: string[] = [];
const site = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    if (req.method === "POST") clicked.push(await req.text());
    return new Response(req.method === "POST" ? "ok" : PAGE, { headers: { "content-type": "text/html" } });
  },
});
const provider = new LocalLeaseProvider({ warmPoolSize: 0, maxConcurrent: 1 });
let control: BrowserControl;
let session: RuntimeSession;

beforeAll(async () => {
  const deadlineMs = Date.now() + 120_000;
  const pending = await provider.acquire(
    {
      principalId: "moving-target",
      engineDigest: provider.engineInfo.digest,
      renderProfile: { mode: "headless-new", viewport: { width: 1280, height: 720 } },
      egressPolicy: { allowLoopbackOrigins: [site.url.origin, "http://127.0.0.1:9"] },
      deadlineMs,
    },
    "moving-target",
    deadlineMs,
  );
  if (!pending.ok) throw new Error("no browser");
  const { lease, controlToken } = await provider.ready(pending);
  control = await provider.openControl(lease, "full", { token: controlToken.token });
  session = new RuntimeSession(control);
}, 30_000);
afterAll(async () => {
  await session?.close();
  await provider.close();
  site.stop(true);
});
beforeEach(() => {
  clicked = [];
});

const open = (page: string) => session.goto(`${site.url.origin}/${page}`);
async function refFor(after: string, node: RegExp): Promise<string> {
  const { tree } = await session.snapshot({ diff: false });
  const ref = tree.slice(tree.indexOf(after)).match(node)?.[1];
  if (!ref) throw new Error(`no ${node} after "${after}" in:\n${tree}`);
  return ref;
}
async function deleteBob(humanize: boolean | HumanizeOptions) {
  const target = await refFor("Bob invoice", /button (@e\d+) "Delete"/);
  const receipt = await session.act({ op: "click", target }, { humanize });
  await Bun.sleep(50);
  return receipt;
}
/** A person pressing the mouse at a point, next to whatever the agent is doing. */
async function personClicks(x: number, y: number) {
  const send = getGuardedControlBridge(control)?.dispatchGuardedCdp;
  for (const type of ["mousePressed", "mouseReleased"])
    await send?.("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
}

/** Slow enough that a click 130 ms in always lands while the agent's mouse is still travelling. */
const SLOW = { speed: 0.5, keyboard: false };

const WITHHELD = { ok: false, effect: "refused", evidence: { notSent: true } };

for (const humanize of [false, true]) {
  describe(humanize ? "human-like click" : "direct click", () => {
    for (const [page, what] of [
      ["reuse", "the rows are redrawn in place"],
      ["shift", "a new row pushes the others down"],
      ["offline", "the rows are redrawn while other requests fail"],
    ] as const) {
      test(`sends nothing when ${what} under the pointer`, async () => {
        await open(page);
        expect(await deleteBob(humanize)).toMatchObject(WITHHELD);
        expect(clicked).toEqual([]);
      });
    }

    for (const [page, what, logged] of [
      ["still", "nothing moves", "Bob invoice"],
      ["hover", "hovering swaps the row's date for an action", "Bob invoice"],
      ["ticking", "a clock ticks in the row", "Bob invoice"],
      ["reacts", "the page relabels the row on press", "Bob invoice (deleting)"],
      ["stepper", "the button acts on press and the row then updates", "add Bob invoice"],
    ] as const) {
      test(`goes through once when ${what}`, async () => {
        await open(page);
        const target = await refFor("Bob invoice", /button (@e\d+) "Delete"/).catch(() => "");
        expect(target).not.toBe("");
        // A row with a clock never matches its snapshot exactly, so name the button by its place there.
        const step = { op: "click", target: page === "ticking" ? "li:nth-child(2) button" : target } as const;
        expect(await session.act(step, { humanize })).toMatchObject({ ok: true, effect: "confirmed" });
        await Bun.sleep(50);
        expect(clicked).toEqual([logged]);
      });
    }

    test("goes through when hovering renames the button", async () => {
      await open("still");
      const target = await refFor("", /button (@e\d+) "Following"/);
      expect(await session.act({ op: "click", target }, { humanize })).toMatchObject({ effect: "confirmed" });
      expect(clicked).toEqual(["Unfollow"]);
    });
  });
}

test("a row that is reused while the button is held is not clicked, and the result is unknown", async () => {
  await open("hold");
  expect(await deleteBob(true)).toMatchObject({
    ok: false,
    outcome: "action_unknown_after_dispatch",
    effect: "unverifiable",
  });
  expect(clicked).toEqual([]);
});

test("a person's click while the agent's mouse travels reaches the page, and the agent's click is still checked", async () => {
  for (const page of ["still", "reuse"]) {
    clicked = [];
    await open(page);
    const [receipt] = await Promise.all([deleteBob(SLOW), Bun.sleep(130).then(() => personClicks(620, 310))]);
    if (page === "still") {
      // The person just caused the same request, so the receipt may say it cannot tell whose it was.
      expect(receipt.effect).not.toBe("refused");
      expect(clicked.sort()).toEqual(["Bob invoice", "Unfollow"]);
    } else {
      expect(receipt).toMatchObject(WITHHELD);
      expect(clicked).toEqual(["Unfollow"]);
    }
  }
}, 20_000);

test("a person's click while the agent fills a field reaches the page", async () => {
  await open("still");
  const target = await refFor("", /textbox (@e\d+) "Note"/);
  const fill = session.act({ op: "fill", target, value: "hello there" }, { humanize: SLOW });
  await Bun.sleep(130);
  await personClicks(620, 310);
  await fill;
  expect(clicked).toEqual(["Unfollow"]);
}, 20_000);
