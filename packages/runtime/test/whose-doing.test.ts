// SPDX-License-Identifier: Apache-2.0
// Things that happen while a step is going on and are not its doing: a person's own click, a timer, another tab. The
// website's log says what really came of the step.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ActionStep, ActReceipt } from "@belljar/contracts";
import { LocalLeaseProvider, type QuietBrowserControl } from "@belljar/engine";
import { RuntimeSession } from "../src/index.ts";

const PAGE = `<!doctype html><title>Desk</title><style>button,a,input{position:fixed;width:120px;height:30px}</style>
<button id=works style="left:40px;top:40px">Archive</button><button id=idle style="left:40px;top:100px">Idle</button>
<button id=late style="left:40px;top:160px">Later</button><input id=note aria-label=Note style="left:40px;top:220px">
<button id=person style="left:600px;top:40px">Follow</button><a id=away href="/away" style="left:600px;top:100px">Away</a>
<button id=writes style="left:600px;top:160px">Writes</button><div id=out style="position:fixed;top:300px"></div><script>
const say = (what) => fetch("/log", { method: "POST", body: what });
const $ = (id) => document.getElementById(id);
works.onclick = () => say("works"); person.onclick = () => say("person"); $("late").onclick = () => setTimeout(say, 60, "late");
$("idle").addEventListener("click", () => { window.seen = true; }); $("note").addEventListener("keydown", () => { window.seen = true; });
$("writes").onclick = () => { out.textContent = "Written"; };
$("idle").addEventListener("mouseenter", () => { window.over = true; });
if (location.search === "?poll") { let once = setInterval(() => { clearInterval(once); say("poll"); }, Number(location.hash.slice(1))); }
if (location.search === "?clock") setInterval(() => { out.textContent = String(performance.now()); }, 20);
</script>`;

let log: string[] = [];
const site = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    if (request.method === "POST") log.push(await request.text());
    const { pathname } = new URL(request.url);
    const body = pathname === "/" ? PAGE : `<title>${pathname}</title>`;
    return new Response(request.method === "POST" ? "ok" : body, {
      headers: { "content-type": "text/html" },
    });
  },
});
const { origin } = site.url;
const provider = new LocalLeaseProvider({ warmPoolSize: 0, maxConcurrent: 1 });
let control: QuietBrowserControl;
let session: RuntimeSession;
let end: () => Promise<unknown>;
beforeAll(async () => {
  const lease = provider.acquire({
    principalId: "whose-doing",
    renderProfile: { mode: "headless-new", viewport: { width: 1000, height: 600 } },
    egressPolicy: { allowLoopbackOrigins: [origin] },
    deadlineMs: Date.now() + 240_000,
  });
  ({ control } = await lease.ready);
  session = new RuntimeSession(control);
  end = () => lease.end("completed");
}, 60_000);
afterAll(async () => {
  await session?.close();
  await end?.();
  await provider.close();
  await site.stop(true);
});

const SPOTS = { person: [650, 55], away: [650, 115], writes: [650, 175], works: [90, 55] } as const;
/** A person with a mouse of their own. */
async function personClicks(on: keyof typeof SPOTS): Promise<void> {
  const [x, y] = SPOTS[on];
  for (const type of ["mousePressed", "mouseReleased"])
    await control.cdp.send(
      "Input.dispatchMouseEvent",
      { type, x, y, button: "left", clickCount: 1 },
      control.sessionId,
    );
}

/** Does something else once a command of the step was sent. */
async function during(
  step: ActionStep,
  { after: [method, type], pauseMs = 0, meanwhile, page = "", humanize = false }: Meanwhile,
  options: { settleMaxMs?: number } = {},
): Promise<ActReceipt> {
  await session.goto(`${origin}/${page}`);
  log = [];
  const { cdp } = control;
  const send = cdp.send;
  let other: Promise<unknown> | undefined;
  const spied = (...sent: Parameters<typeof send>) => {
    const reply = send.apply(cdp, sent);
    const { type: sentType } = (sent[1] ?? {}) as { type?: string };
    if (!other && sent[0] === method && sentType === type)
      other = reply.then(() => Bun.sleep(pauseMs)).then(() => meanwhile());
    return reply;
  };
  cdp.send = spied as typeof send;
  try {
    const receipt = await session.act(step, { humanize, ...options });
    await other;
    await Bun.sleep(40);
    return receipt;
  } finally {
    cdp.send = send;
  }
}
interface Meanwhile {
  readonly after: readonly [method: string, type?: string];
  readonly pauseMs?: number;
  readonly meanwhile: () => Promise<unknown> | unknown;
  readonly page?: string;
  readonly humanize?: boolean;
}
const expectOf = ({ effect }: ActReceipt) => expect(effect);
const PRESSED = ["Input.dispatchMouseEvent", "mousePressed"] as const;
const RELEASED = ["Input.dispatchMouseEvent", "mouseReleased"] as const;
const click = (target: string) => ({ op: "click", target }) as const;

describe("a person who clicks", () => {
  test("while our button is down takes the click away, and the receipt says so", async () => {
    for (const on of ["person", "writes", "works"] as const) {
      const receipt = await during(click("#late"), {
        after: PRESSED,
        meanwhile: () => personClicks(on),
        humanize: true,
      });
      expect(log).not.toContain("late");
      expect(receipt).toMatchObject({
        ok: false,
        effect: "unverifiable",
        outcome: "action_unknown_after_dispatch",
        evidence: { reason: "click_cut_short" },
      });
      expect(receipt.error).toContain("somebody else pressed the mouse on button");
    }
  }, 30_000);

  test("right after us gets no credit for it, whether it sends, writes or leads away", async () => {
    for (const on of ["person", "writes", "away"] as const)
      for (const pauseMs of [0, 5, 60]) {
        const meanwhile = () => personClicks(on);
        const receipt = await during(click("#idle"), { after: RELEASED, pauseMs, meanwhile });
        expect([on, pauseMs, receipt.effect]).not.toEqual([on, pauseMs, "confirmed"]);
      }
  }, 60_000);

  test("does not fulfil what we expected of our own click", async () => {
    for (const expect of [
      { request: { method: "POST", path: "/log" } },
      { textContains: "Written" },
    ] as const) {
      const isRequest = "request" in expect;
      const receipt = await during(
        { op: "click", target: "#idle", expect },
        { after: RELEASED, pauseMs: 20, meanwhile: () => personClicks(isRequest ? "person" : "writes") },
        { settleMaxMs: 400 },
      );
      expectOf(receipt).not.toBe("confirmed");
    }
  }, 30_000);

  test("does not take the credit for what we did", async () => {
    for (const pauseMs of [0, 5]) {
      const meanwhile = () => personClicks("person");
      const receipt = await during(click("#works"), { after: RELEASED, pauseMs, meanwhile });
      expect(log).toContain("works");
      expect(receipt.effect).toBe("confirmed");
    }
  }, 30_000);

  test("while we press a key, type or point is no proof of that either", async () => {
    const key = { op: "press", target: "#note", key: "ArrowLeft" } as const;
    const pressed = await during(key, {
      after: ["Input.dispatchKeyEvent", "keyUp"],
      meanwhile: () => personClicks("person"),
    });
    expect(pressed.evidence.requestMatched).toBeUndefined();
    const hovered = await during(
      { op: "hover", target: "#idle" },
      {
        after: ["Input.dispatchMouseEvent", "mouseMoved"],
        meanwhile: () => personClicks("writes"),
        humanize: true,
      },
    );
    expect(hovered.effect).toBe("unverifiable");
    const filled = await during(
      { op: "fill", target: "#note", value: "Hello" },
      { after: ["Input.insertText"], meanwhile: () => personClicks("person") },
    );
    expect(filled).toMatchObject({ effect: "confirmed", evidence: { valueReadback: "Hello" } });
  }, 30_000);
});

describe("the page by itself", () => {
  test("a timer that sends something during a click that does nothing proves nothing", async () => {
    for (let i = 0; i < 6; i++) {
      await session.goto(`${origin}/?poll#${150 + i * 25}`);
      log = [];
      await Bun.sleep(60);
      const receipt = await session.act(click("#idle"));
      expect([i, receipt.effect]).not.toEqual([i, "confirmed"]);
    }
  }, 30_000);

  test("what our click asks for 60 ms later is its own", async () => {
    await session.goto(origin);
    log = [];
    expect((await session.act(click("#late"))).effect).toBe("confirmed");
    expect(log).toEqual(["late"]);
  }, 30_000);

  test("a clock is no answer to the pointer", async () => {
    await session.goto(`${origin}/?clock`);
    await session.act({ op: "hover", target: "#works" });
    await Bun.sleep(100);
    expect((await session.act({ op: "hover", target: "#idle" })).effect).toBe("unverifiable");
  }, 30_000);
});

test("a tab that came from elsewhere is not ours", async () => {
  const browserContextId = await control.targets.context();
  const meanwhile = () =>
    control.cdp.send("Target.createTarget", { url: `${origin}/elsewhere`, browserContextId });
  const receipt = await during(click("#idle"), { after: RELEASED, pauseMs: 20, meanwhile });
  const stray = (await session.tabs()).filter(({ active }) => !active);
  expect(stray).toHaveLength(1);
  expect(receipt.openedTab).toBeUndefined();
  expect(receipt.effect).not.toBe("confirmed");
  // Chrome slows down the timers of a tab that is behind another.
  await session.closeTab(stray[0]?.targetId ?? "");
}, 30_000);

test("a link to a site that is not allowed is refused, every single time", async () => {
  const elsewhere = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("elsewhere") });
  try {
    for (let i = 0; i < 50; i++) {
      await session.goto(`${origin}/?${i}`);
      const expression = `document.getElementById("away").href = "${elsewhere.url.origin}/"`;
      await control.evaluateIsolated(expression);
      const { effect, outcome } = await session.act(click("#away"));
      expect([i, effect, outcome]).toEqual([i, "refused", "egress_refused"]);
    }
  } finally {
    await elsewhere.stop(true);
  }
}, 60_000);

describe("a page that goes elsewhere", () => {
  const leave = `location.href = "/next"`;
  const once = (then: string) => `onmousemove = () => { onmousemove = null; ${then}; }`;
  const cases = {
    "as the pointer arrives": [once(leave), "", false],
    "30 ms after the pointer arrived": [once(`setTimeout(() => { ${leave}; }, 30)`), "", false],
    "100 ms after the pointer arrived": [once(`setTimeout(() => { ${leave}; }, 100)`), "", false],
    "at our click": ["", leave, true],
    "after our click, by a promise": ["", `Promise.resolve().then(() => { ${leave}; })`, true],
    "after our click, by a message": [
      "",
      `const { port1, port2 } = new MessageChannel(); port1.onmessage = () => { ${leave}; }; port2.postMessage(0)`,
      true,
    ],
    "60 ms after our click": ["", `setTimeout(() => { ${leave}; }, 60)`, true],
    "after an answer to our click": ["", `fetch("/log").then(() => { ${leave}; })`, true],
    "after our click asked its database": [
      `indexedDB.open("notes")`,
      `indexedDB.open("notes").onsuccess = () => { ${leave}; }`,
      true,
    ],
  } as const;
  test.each(Object.entries(cases))(
    "%s",
    async (_when, [script, onclick, isOurs]) => {
      // At a person's pace a timer of the page can fire just as our button comes up, and then nobody can tell.
      const paces = script.includes("setTimeout") ? [false] : [false, { speed: 4 }];
      for (const expect_ of [undefined, { urlContains: "/next" }])
        for (const humanize of paces) {
          await session.goto(origin);
          const button = `<button id=b style="position:fixed;left:40px;top:40px">Pay</button>`;
          const code = `document.getElementById("b").onclick = () => { ${onclick} }; ${script}`;
          await control.evaluateIsolated(`(() => {
          document.body.innerHTML = ${JSON.stringify(button)};
          const added = document.createElement("script");
          added.textContent = ${JSON.stringify(code)};
          document.head.append(added);
        })()`);
          const receipt = await session.act({ op: "click", target: "#b", expect: expect_ }, { humanize });
          const said = receipt.effect === "confirmed";
          expect([Boolean(expect_), humanize, said]).toEqual([Boolean(expect_), humanize, isOurs]);
        }
    },
    30_000,
  );
});
