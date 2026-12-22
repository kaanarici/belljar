// SPDX-License-Identifier: Apache-2.0
// Lists that move while a click is on its way. The website's own log decides what was clicked.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { type BrowserSession, createBrowser } from "@belljar/sdk";

const PAGE = `<!doctype html><title>Inbox</title>
<style>body{margin:20px;font:16px sans-serif}li{list-style:none;height:40px}span{display:inline-block;width:220px}</style>
<ul id=l></ul><script>
const how = location.pathname.slice(1), l = document.getElementById("l");
let rows = ["Ada lunch", "Bob invoice", "Cy parcel", "Dee offsite"];
const say = (what) => fetch("/log", { method: "POST", body: what });
const add = (name, first) => {
  const li = document.createElement("li");
  li.innerHTML = "<span></span> <button>Delete</button>";
  li.firstChild.textContent = name;
  const b = li.querySelector("button");
  b.onclick = () => say(li.firstChild.textContent);
  if (how === "hold") b.onpointerdown = () => setTimeout(redraw, 15);
  if (how === "reacts") b.onpointerdown = () => { li.firstChild.textContent += " (deleting)"; b.textContent = "Deleting"; };
  if (how === "hover") li.onmouseenter = () => li.append(Object.assign(document.createElement("button"), { textContent: "Archive" }));
  first ? l.prepend(li) : l.append(li);
};
rows.forEach((name) => add(name));
const redraw = () => { rows = ["New mail", ...rows].slice(0, 4); rows.forEach((name, i) => (l.children[i].firstChild.textContent = name)); };
if (how === "reuse") l.addEventListener("mousemove", redraw, { once: true });
if (how === "shift") l.addEventListener("mousemove", () => add("New mail", true), { once: true });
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
const browser = createBrowser();
let session: BrowserSession;

beforeAll(async () => {
  session = await browser.open({ allow: [site.url.origin] });
});
afterAll(async () => {
  await session?.close();
  site.stop(true);
});
beforeEach(() => {
  clicked = [];
});

async function deleteBob(page: string, humanize: boolean) {
  await session.goto(`${site.url.origin}/${page}`);
  const { tree } = await session.snapshot({ diff: false });
  const target = tree.slice(tree.indexOf("Bob invoice")).match(/button (@e\d+) "Delete"/)?.[1];
  if (!target) throw new Error(`no Delete button for Bob in:\n${tree}`);
  const receipt = await session.act({ op: "click", target }, { humanize });
  await Bun.sleep(50);
  return receipt;
}

for (const humanize of [false, true]) {
  const how = humanize ? "human-like" : "direct";
  for (const [page, what] of [
    ["reuse", "the rows are redrawn in place"],
    ["shift", "a new row pushes the others down"],
  ] as const) {
    test(`${how} click deletes nothing when ${what} under the pointer`, async () => {
      const receipt = await deleteBob(page, humanize);
      expect(clicked).toEqual([]);
      expect(receipt).toMatchObject({ ok: false, effect: "refused" });
    });
  }
  for (const [page, what, logged] of [
    ["still", "nothing moves", "Bob invoice"],
    ["hover", "hovering adds a button to the row", "Bob invoice"],
    ["reacts", "the page relabels the row on press", "Bob invoice (deleting)"],
  ] as const) {
    test(`${how} click goes through when ${what}`, async () => {
      const receipt = await deleteBob(page, humanize);
      expect(clicked).toEqual([logged]);
      expect(receipt).toMatchObject({ ok: true, effect: "confirmed" });
    });
  }
}

test("a row redrawn while the button is held down is not deleted", async () => {
  const receipt = await deleteBob("hold", true);
  expect(clicked).toEqual([]);
  expect(receipt).toMatchObject({ ok: false, effect: "refused", evidence: { reason: "stale_snapshot" } });
});
