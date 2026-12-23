// SPDX-License-Identifier: Apache-2.0
// Pages that move or change while a click is on its way. The website's own log decides what was clicked.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { HumanizeOptions } from "@belljar/contracts";
import { LocalLeaseProvider, type QuietBrowserControl } from "@belljar/engine";
import { RuntimeSession } from "../src/index.ts";

const PAGE = `<!doctype html><title>Inbox</title>
<style>body{margin:20px;font:16px sans-serif}li{list-style:none;height:40px}span,time{display:inline-block;width:220px}</style>
<ul id=l></ul><button id=follow style="position:fixed;left:600px;top:300px">Following</button>
<input aria-label=Note style="position:fixed;left:600px;top:400px"><script>
const how = location.pathname.slice(1), l = document.getElementById("l"), follow = document.getElementById("follow");
let rows = ["Ada lunch", "Bob invoice 1043", "Cy parcel", "Dee offsite"];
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
  if (how === "saving") b.onpointerdown = () => setTimeout(() => { who.textContent = "Saving your changes"; }, 15);
  if (how === "ages") time.textContent = l.children.length + "m ago";
  if (how === "field") li.append(Object.assign(document.createElement("input"), { ariaLabel: "Note for " + name, oninput() { say(name + "=" + this.value); } }));
  if (how === "rebuilt") li.onmouseenter = () => {
    li.innerHTML = "<span></span> <time>Share</time> <button>Delete</button>";
    li.firstChild.textContent = name;
    li.querySelector("button").onclick = () => say(name);
  };
  if (how === "hover") li.onmouseenter = () => { time.textContent = "Archive"; };
  if (how === "ticking") setInterval(() => { time.textContent = String(performance.now() | 0); }, 60);
  first ? l.prepend(li) : l.append(li);
};
rows.forEach((name) => add(name));
const redraw = () => {
  rows = ["New mail", ...rows].slice(0, 4);
  rows.forEach((name, i) => {
    const [who, time] = l.children[i].children;
    who.textContent = name;
    time.textContent = "10:4" + (i + 8);
  });
};
follow.onmouseenter = () => { follow.textContent = "Unfollow"; };
follow.onclick = () => say(follow.textContent);
const rowOf = (e) => e.target.closest("li")?.firstChild.textContent;
for (const type of ["dblclick", "auxclick", "contextmenu"]) l.addEventListener(type, (e) => say(type + " " + rowOf(e)));
if (how === "sorting") l.addEventListener("click", () => add("New mail", true), { once: true });
if (how === "cards") for (const li of l.children) li.draggable = true;
if (how === "cards") l.addEventListener("dragstart", (e) => say("dragged " + rowOf(e)));
if (how === "reuse" || how === "cards") l.addEventListener("mousemove", redraw, { once: true });
if (how.startsWith("rows-")) {
  // Rows of one kind that are clicked themselves, or that have a button. They are kept, or built anew.
  const [, kind, change] = how.split("-");
  const row = (name) => {
    const one = document.createElement(kind === "button" ? "li" : kind);
    one.innerHTML = "<span>" + name + "</span>" + (kind === "button" ? "<button>Delete</button>" : "");
    one.onclick = () => say(one.firstChild.textContent);
    one.style.cssText = "display:block;height:40px";
    return one;
  };
  l.replaceChildren(...rows.map(row));
  l.addEventListener("mousemove", () => {
    if (change === "moved") return l.prepend(row("New mail"));
    rows = ["New mail", ...rows];
    if (change === "reused") [...l.children].forEach((one, i) => (one.firstChild.textContent = rows[i]));
    if (change === "rebuilt") l.replaceChildren(...rows.map(row));
    if (change === "replaced") l.outerHTML = "<ul></ul>", document.querySelector("ul").replaceChildren(...rows.map(row));
  }, { once: true });
}
if (how === "ages") l.addEventListener("mousemove", () => {
  [...l.children].forEach((li, i) => (li.children[1].textContent = i + 1 + "m ago"));
}, { once: true });
if (how === "countdown") { let n = 29; setInterval(() => { follow.textContent = "Refresh (" + --n + "s)"; }, 50); }
if (how === "late-name") follow.onmouseenter = () => setTimeout(() => { follow.textContent = "Unfollow"; }, 80);
if (how === "early") addEventListener("pointerdown", () => say("heard early"), { capture: true, once: true });
if (how === "early" || how === "field") l.addEventListener("mousemove", () => add("New mail", true), { once: true });
const jobs = (first, texts) => {
  l.innerHTML = texts.map((text, i) => "<li>" + first(i) + " <time>" + text + "</time> <button>Go</button></li>").join("");
  [...l.children].forEach((li, i) => (li.lastChild.onclick = () => say("go " + i)));
  return (next) => [...l.children].forEach((li, i) => (li.children[1].textContent = next[i]));
};
if (how === "statuses") {
  const show = jobs((i) => "<span>Build #104" + i + "</span>", ["New", "Running", "Queued", "Waiting"]);
  l.addEventListener("mousemove", () => show(["Running", "Done", "Running", "Queued"]), { once: true });
}
if (how === "cancelling") {
  const show = jobs((i) => "<span>Build #104" + i + "</span>", ["New", "Running", "Queued", "Waiting"]);
  l.addEventListener("pointerdown", () => show(["New", "Cancelling", "Running", "Queued"]));
}
if (how === "auction") {
  const at = (n) => [0, 1, 2, 3].map((i) => "00:3" + (i + n));
  const show = jobs((i) => "<img width=160 height=20 src='data:image/svg+xml,<svg xmlns=%22http://www.w3.org/2000/svg%22 id=%22" + i + "%22/>'>", at(0));
  l.addEventListener("mousemove", () => show(at(1)), { once: true });
}
if (how === "clocks") {
  const at = (n) => [0, 1, 2, 3].map((i) => "00:3" + (i + n));
  const show = jobs(() => "<i></i>", at(0));
  l.addEventListener("mousemove", () => show(at(1)), { once: true });
}
if (how === "trash") {
  l.innerHTML = "<li><button style='width:600px;height:36px'>Empty trash</button></li><li><input aria-label='Note for Bob'></li>";
  l.querySelector("button").onclick = () => say("emptied");
  l.querySelector("input").oninput = (e) => say("Bob=" + e.target.value);
  l.addEventListener("mousemove", () => add("New mail", true), { once: true });
}
if (how === "swapped") follow.onmouseenter = () => {
  const b = Object.assign(document.createElement("button"), { textContent: "Unfollow", onclick: () => say("Unfollow") });
  b.style.cssText = follow.style.cssText;
  follow.replaceWith(b);
};
if (how === "covered") {
  document.body.insertAdjacentHTML("beforeend", "<div id=card style='position:fixed;left:580px;top:280px;width:200px;height:80px'></div>");
  card.append(follow); follow.style.cssText = "position:absolute;left:20px;top:20px"; follow.onclick = null;
  card.onclick = () => say("card");
  card.onmouseenter = () => card.insertAdjacentHTML("beforeend", "<div style='position:absolute;inset:0'>Quick look</div>");
}
if (how === "css-swap") {
  document.head.insertAdjacentHTML("beforeend", "<style>#swap a+a,#swap:hover a{display:none}#swap:hover a+a{display:inline}</style>");
  document.body.insertAdjacentHTML("beforeend", "<div id=swap style='position:fixed;left:600px;top:200px'><a href='#a'>Shoe $40</a><a href='#b'>View shoe</a></div>");
  swap.onclick = () => say("shoe");
}
if (how === "stretched" || how === "sliding") {
  document.head.insertAdjacentHTML("beforeend", "<style>.card{position:relative;width:200px;height:120px}.card h3{margin:0;padding-top:80px;transition:padding .3s}.card:hover h3{padding-top:5px}.card a::after{content:'';position:absolute;inset:0}</style>");
  document.body.insertAdjacentHTML("beforeend", "<div style='position:fixed;left:600px;top:0'><div class=card>" + (how === "stretched" ? "<h3><a href='#c'>Trip to Rome</a></h3>" : "<h3><b role=link tabindex=0>Trip to Rome</b></h3>") + "</div></div>");
  document.querySelector(".card").onclick = () => say("Rome");
}
if (how === "stacked" || how === "menu" || how === "tooltip" || how === "details" || how === "photos" || how === "panels" || how === "lines") {
  const inside = {
    stacked: "<a href='#x' class=under>Trip to Rome</a><a href='#x' class=over>Photo two</a>",
    menu: "<a href='#x' class=under>Trip to Rome</a><div class=over><a href='#x'>Trip</a><br><a href='#y'>Log out</a></div>",
    tooltip: "<button class=under>Trip to Rome</button><div class=over role=button tabindex=0>Opens the trip</div>",
    photos: "<div class=track><div class=slide><a href='#x'>Trip to Rome</a></div><div class=slide><a href='#x'>Second photo</a></div></div>",
    panels: "<ul class=track><li class=slide><a href='#x'>Trip to Rome</a></li><li class=slide><a href='#x'>Details</a></li></ul>",
    lines: "<div class=track><div class=slide><a href='#x'>Trip to Rome</a></div><div class=slide>Reviews</div><p>A long weekend</p></div>",
    details: "<a href='#x' class=slides>Trip to Rome</a><ul class=lines><li>Two nights</li><li>Breakfast</li></ul>",
  }[how];
  document.head.insertAdjacentHTML("beforeend", "<style>#tile{position:fixed;left:600px;top:0;width:200px;height:60px}#tile .under,#tile .over{position:absolute;inset:0}#tile .over{display:none}#tile:hover .over{display:block}#tile .slides{position:absolute;top:0}#tile:hover .slides{top:120px}#tile .lines{margin:0;padding:0}#tile{overflow:hidden}#tile .track{margin:0;padding:0;transition:margin .1s}#tile .slide{height:60px;list-style:none}#tile .slide a{display:block;height:60px}#tile:hover .track{margin-top:-60px}</style>");
  document.body.insertAdjacentHTML("beforeend", "<div id=tile>" + inside + "</div>");
  tile.onclick = () => say("Rome");
}
if (how === "deck" || how === "preview" || how === "highlight") {
  document.head.insertAdjacentHTML("beforeend", "<style>#deck{position:fixed;left:600px;top:0;width:200px;height:60px;overflow:hidden}#deck>div{height:60px}#deck a{display:block;height:60px}#deck .cover{position:absolute;inset:0;z-index:1}</style>");
  const item = (text) => "<div><a href='#rome'>" + text + "</a></div>";
  document.body.insertAdjacentHTML("beforeend", "<section id=deck>" + item("Trip to Rome") + item("Second photo") + "</section>");
  deck.onclick = () => say("Rome");
  deck.addEventListener("mouseenter", () => {
    if (how === "deck") deck.append(deck.firstElementChild);
    if (how === "preview") deck.insertAdjacentHTML("afterbegin", "<div class=cover><a href='#rome'>Preview</a></div>");
    if (how === "highlight") deck.insertAdjacentHTML("afterbegin", "<div class=cover></div>");
  }, { once: true });
}
if (how === "fields") {
  l.innerHTML = ["Ada", "Bob", "Cy", "Dee"].map((name, i) => "<li><input value=" + name + "> <time>" + ["New", "Running", "Queued", "Waiting"][i] + "</time> <button>Go</button></li>").join("");
  [...l.children].forEach((li, i) => (li.lastChild.onclick = () => say("go " + i)));
  l.addEventListener("mousemove", () => { l.children[1].children[1].textContent = "Queued"; l.children[2].children[1].textContent = "Running"; }, { once: true });
}
if (how === "framed") document.body.innerHTML = '<iframe src="/reuse" width=700 height=400 style="border:7px solid;padding:10px"></iframe>';
if (how === "bordered") document.body.innerHTML = '<iframe src="/still" width=700 height=400 style="border:60px solid;padding:30px"></iframe>';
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
let control: QuietBrowserControl;
let session: RuntimeSession;

beforeAll(async () => {
  const lease = provider.acquire({
    principalId: "moving-target",
    renderProfile: { mode: "headless-new", viewport: { width: 1280, height: 720 } },
    egressPolicy: { allowLoopbackOrigins: [site.url.origin, "http://127.0.0.1:9"] },
    deadlineMs: Date.now() + 120_000,
  });
  ({ control } = await lease.ready);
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
/** The first such control after that text. */
async function refFor(after: string, role: string, name: string, at = 0): Promise<string> {
  const { tree, nodes } = await session.snapshot({ diff: false });
  const refs = tree.slice(tree.indexOf(after)).match(/@e\d+/g) ?? [];
  const isIt = (ref: string) =>
    nodes[ref]?.role === role && [nodes[ref]?.name, nodes[ref]?.label].includes(name);
  const ref = refs.filter(isIt)[at];
  if (!ref) throw new Error(`no ${role} "${name}" after "${after}" in:\n${tree}`);
  return ref;
}
async function deleteBob(humanize: boolean | HumanizeOptions) {
  const target = await refFor("Bob invoice 1043", "button", "Delete");
  const receipt = await session.act({ op: "click", target }, { humanize });
  await Bun.sleep(50);
  return receipt;
}
/** A person pressing the mouse at a point, next to whatever the agent is doing. */
async function personClicks(x: number, y: number) {
  for (const type of ["mousePressed", "mouseReleased"])
    await control.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
}

/** Slow enough that a click 130 ms in always lands while the agent's mouse is still travelling. */
const SLOW = { speed: 0.5, keyboard: false };
const startFarAway = () => session.act({ op: "hover", target: { x: 1200, y: 700 } }, { humanize: true });

/** Held back, and never called refused: a caller could take that for safe to repeat. */
const WITHHELD = { ok: false, outcome: "action_unknown_after_dispatch", effect: "unverifiable" };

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

    for (const [how, more, logged] of [
      ["right", { button: "right" }, ["contextmenu", "auxclick"]],
      ["middle", { button: "middle" }, ["auxclick"]],
      ["double", { count: 2 }, ["", "", "dblclick"]],
    ] as const)
      test(`a ${how} click reaches its own row, and no other`, async () => {
        const click = async (page: string) => {
          await open(page);
          const target = await refFor("Bob invoice 1043", "button", "Delete");
          const receipt = await session.act({ op: "click", target, ...more }, { humanize });
          await Bun.sleep(50);
          return receipt;
        };
        await click("still");
        expect(clicked.toSorted()).toEqual(
          logged.map((type) => `${type} Bob invoice 1043`.trim()).toSorted(),
        );
        clicked = [];
        for (const page of ["reuse", "shift"]) expect(await click(page)).toMatchObject(WITHHELD);
        expect(clicked).toEqual([]);
      });

    for (const kind of ["li", "div", "button"])
      test(`sends nothing when its ${kind} is that of another row by then`, async () => {
        for (const change of ["moved", "reused", "rebuilt", "replaced"]) {
          await open(`rows-${kind}-${change}`);
          const target = `ul > :nth-child(2)${kind === "button" ? " button" : ""}`;
          const receipt = await session.act({ op: "click", target }, { humanize });
          await Bun.sleep(50);
          expect([change, clicked, receipt.outcome]).toEqual([change, [], WITHHELD.outcome]);
        }
        await open(`rows-${kind}-kept`);
        await session.act({ op: "click", target: "ul > :nth-child(2)" }, { humanize });
        await Bun.sleep(50);
        expect(clicked).toEqual(["Bob invoice 1043"]);
      });

    test("the second half of a double click does not go to the row that took the place", async () => {
      await open("sorting");
      const target = await refFor("Bob invoice 1043", "button", "Delete");
      expect(await session.act({ op: "click", target, count: 2 }, { humanize })).toMatchObject(WITHHELD);
      await Bun.sleep(50);
      expect(clicked).toEqual(["Bob invoice 1043"]);
    });

    test("a card that shows something else by then is not dragged", async () => {
      await open("cards");
      const drag = { op: "drag", target: "li:nth-child(2)", to: "#follow" } as const;
      expect(await session.act(drag, { humanize })).toMatchObject(WITHHELD);
      expect(clicked).toEqual([]);
      clicked = [];
      await session.act(drag, { humanize });
      expect(clicked).toEqual(["dragged Ada lunch"]);
    });

    for (const [page, what, logged] of [
      ["still", "nothing moves", "Bob invoice 1043"],
      ["bordered", "it is in a frame with a thick border", "Bob invoice 1043"],
      ["hover", "hovering swaps the row's date for an action", "Bob invoice 1043"],
      ["ticking", "a clock ticks in the row", "Bob invoice 1043"],
      ["ages", "every row's age moves on by one", "Bob invoice 1043"],
      ["rebuilt", "hovering rebuilds the row with an action for its date", "Bob invoice 1043"],
      ["saving", "the row's name changes after the press", "Saving your changes"],
      ["reacts", "the page relabels the row on press", "Bob invoice 1043 (deleting)"],
      ["stepper", "the button acts on press and the row then updates", "add Bob invoice 1043"],
    ] as const) {
      test(`goes through once when ${what}`, async () => {
        await open(page);
        const target = await refFor("Bob invoice 1043", "button", "Delete").catch(() => "");
        expect(target).not.toBe("");
        // A row with a clock never matches its snapshot exactly, so name the button by its place there.
        const step = { op: "click", target: page === "ticking" ? "li:nth-child(2) button" : target } as const;
        expect(await session.act(step, { humanize })).toMatchObject({ ok: true, effect: "confirmed" });
        await Bun.sleep(50);
        // A direct click is over before the page renames anything.
        expect(clicked).toEqual([page === "saving" && !humanize ? "Bob invoice 1043" : logged]);
      });
    }

    test("a listener on the window heard the withheld click, so nobody is told it was not sent", async () => {
      await open("early");
      expect(await deleteBob(humanize)).toMatchObject({ outcome: "action_unknown_after_dispatch" });
      expect(clicked).toEqual(["heard early"]);
    });

    for (const [page, what] of [["framed", "rows are redrawn inside a frame with a border"]] as const) {
      test(`nothing is clicked when ${what}`, async () => {
        await open(page);
        await Bun.sleep(150);
        expect((await deleteBob(humanize)).ok).toBe(false);
        expect(clicked).toEqual([]);
      });
    }

    for (const [page, role, name, logged] of [
      ["css-swap", "link", "Shoe $40", "shoe"],
      ["stretched", "link", "Trip to Rome", "Rome"],
      ["sliding", "link", "Trip to Rome", "Rome"],
      ["stacked", "link", "Trip to Rome", "Rome"],
      ["menu", "link", "Trip to Rome", "Rome"],
      ["tooltip", "button", "Trip to Rome", "Rome"],
      ["deck", "link", "Trip to Rome", "Rome"],
      ["preview", "link", "Trip to Rome", "Rome"],
      ["highlight", "link", "Trip to Rome", "Rome"],
      ["photos", "link", "Trip to Rome", "Rome"],
      ["panels", "link", "Trip to Rome", "Rome"],
      ["lines", "link", "Trip to Rome", "Rome"],
      ["details", "link", "Trip to Rome", "Rome"],
    ] as const) {
      test(`goes through on a card that changes on hover (${page})`, async () => {
        await open(page);
        await session.act({ op: "click", target: await refFor("", role, name) }, { humanize });
        await Bun.sleep(50);
        expect(clicked).toEqual([logged]);
      });
    }

    for (const [page, what] of [
      ["statuses", "statuses move along a list of numbered builds"],
      ["cancelling", "the press itself changes the statuses"],
      ["auction", "countdowns tick in rows named by a picture"],
      ["fields", "two statuses trade places in rows named by a field"],
      ["clocks", "countdowns tick in rows that have nothing else"],
    ] as const) {
      test(`goes through when ${what}`, async () => {
        await open(page);
        const target = await refFor("", "button", "Go", 1);
        expect((await session.act({ op: "click", target }, { humanize })).effect).toBe("confirmed");
        await Bun.sleep(50);
        expect(clicked).toEqual(["go 1"]);
      });
    }

    for (const op of ["fill", "type"] as const) {
      test(`${op} lands once in its own field when a new row pushes it down`, async () => {
        await open("field");
        const target = await refFor("", "textbox", "Note for Bob invoice 1043");
        const step = op === "fill" ? { op, target, value: "hey" } : { op, target, text: "hey" };
        expect((await session.act(step, { humanize })).effect).not.toBe("refused");
        await Bun.sleep(50);
        expect(clicked.at(-1)).toBe("Bob invoice 1043=hey");
        expect(clicked.filter((entry) => !entry.startsWith("Bob invoice 1043="))).toEqual([]);
      });
    }

    test("filling a field presses no button that took its place", async () => {
      await open("trash");
      const target = await refFor("", "textbox", "Note for Bob");
      await session.act({ op: "fill", target, value: "hey" }, { humanize });
      await Bun.sleep(50);
      expect(clicked.at(-1)).toBe("Bob=hey");
      expect(clicked.filter((entry) => !entry.startsWith("Bob="))).toEqual([]);
    });

    for (const [page, name] of [
      ["countdown", "Following"],
      ["late-name", "Following"],
      ["swapped", "Following"],
      ["covered", "Following"],
    ] as const) {
      test(`goes through on a button that keeps its place (${page})`, async () => {
        await open(page);
        const target = page === "countdown" ? "#follow" : await refFor("", "button", name);
        expect((await session.act({ op: "click", target }, { humanize })).effect).toBe("confirmed");
        await Bun.sleep(50);
        expect(clicked).toHaveLength(1);
      });
    }

    test("goes through when hovering renames the button", async () => {
      await open("still");
      const target = await refFor("", "button", "Following");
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

/** What was clicked. The website hears of a person's click a moment after it. */
async function heardOf(count: number): Promise<string[]> {
  for (let i = 0; i < 100 && clicked.length < count; i++) await Bun.sleep(20);
  return clicked.toSorted();
}

test("a person's click while the agent's mouse travels reaches the page, and the agent's click is still checked", async () => {
  for (const page of ["still", "reuse"]) {
    clicked = [];
    await startFarAway();
    await open(page);
    const [receipt] = await Promise.all([deleteBob(SLOW), Bun.sleep(130).then(() => personClicks(620, 310))]);
    if (page === "still") {
      // The person just caused the same request, so the receipt may say it cannot tell whose it was.
      expect(receipt.effect).not.toBe("refused");
      // A press of theirs while our button is down takes our click away, and then the receipt says so.
      const isLost = receipt.evidence.reason === "click_cut_short";
      const heard = await heardOf(isLost ? 1 : 2);
      expect(heard).toEqual(isLost ? ["Unfollow"] : ["Bob invoice 1043", "Unfollow"]);
    } else {
      expect(receipt).toMatchObject(WITHHELD);
      expect(await heardOf(1)).toEqual(["Unfollow"]);
    }
  }
}, 20_000);

test("a person's click while the agent fills a field reaches the page", async () => {
  await startFarAway();
  await open("still");
  const target = await refFor("", "textbox", "Note");
  const fill = session.act({ op: "fill", target, value: "hello there" }, { humanize: SLOW });
  await Bun.sleep(130);
  await personClicks(620, 310);
  await fill;
  expect(await heardOf(1)).toEqual(["Unfollow"]);
}, 20_000);
