// SPDX-License-Identifier: Apache-2.0
// Text that can be edited and is no form field: what `fill` leaves in it is what was asked for, and nothing of before.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { LocalLeaseProvider } from "@belljar/engine";
import { RuntimeSession } from "../src/index.ts";

/** Keeps its text in a script, as ProseMirror and CodeMirror do, shows some of it, and draws itself anew each time. */
const SCRIPTED = `<div id=ed role=textbox aria-label=Notes contenteditable=true style="white-space:pre-wrap"></div><script>
let doc = Array.from({ length: 200 }, (_, i) => "old " + i).join("\\n"), isAll = false;
const draw = () => { ed.dataset.doc = doc; ed.innerHTML = ""; for (const line of doc.split("\\n").slice(0, 40)) ed.append(Object.assign(document.createElement("div"), { textContent: line || "\\u00a0" })); };
draw();
ed.addEventListener("keydown", (e) => { if ((e.ctrlKey || e.metaKey) && e.key === "a") { isAll = true; e.preventDefault(); getSelection().selectAllChildren(ed); } });
ed.addEventListener("beforeinput", (e) => {
  e.preventDefault();
  if (READONLY) return;
  if (isAll) doc = "";
  isAll = false;
  if (e.inputType === "insertText") doc += e.data;
  if (e.inputType === "insertParagraph" || e.inputType === "insertLineBreak") doc += "\\n";
  draw();
});
</script>`;
const PAGES: Record<string, string> = {
  "/scripted": SCRIPTED.replace("READONLY", "false"),
  "/readonly": SCRIPTED.replace("READONLY", "true"),
  "/plain": `<div id=ed role=textbox aria-label=Notes contenteditable><h2>Old</h2><p>words <b>here</b></p></div><p id=other>Other</p>`,
  "/part": `<div contenteditable><p id=ed>first</p><p id=second>second</p></div>`,
};
/** Takes what is written, and then makes something else of it. */
const KEEPS: Record<string, string> = {
  first: `<div>Pay 10 to Bob</div>`,
  gap: `<div>Pay 10 to Bob</div><div>Only after Friday</div>`,
  amount: `<div>Pay 1000 to Bob</div><div>Not to Eve</div><div>Only after Friday</div>`,
  order: `<div>Not to Eve</div><div>Pay 10 to Bob</div><div>Only after Friday</div>`,
  wrapped: `<p>Pay 10</p><p>to Bob Not</p><p>to Eve &nbsp;Only after Friday</p>`,
};
for (const [name, html] of Object.entries(KEEPS))
  PAGES[`/keeps-${name}`] = `<div id=ed contenteditable role=textbox>old</div><script>
    ed.addEventListener("input", () => setTimeout(() => { ed.innerHTML = ${JSON.stringify(html)}; }, 0));</script>`;
const TEXTS = ["One line.", "Two lines\nof text\n\nand (more", "  if (x) {\n    y();\n  }", "again", ""];

let other = "";
const site = Bun.serve({
  hostname: "::",
  port: 0,
  fetch(request) {
    const { pathname } = new URL(request.url);
    const body =
      pathname === "/framed"
        ? `<iframe src="${other}/plain" width=600 height=300></iframe>`
        : PAGES[pathname];
    return new Response(`<!doctype html><title>Editor</title>${body}`, {
      headers: { "content-type": "text/html" },
    });
  },
});
const origin = `http://127.0.0.1:${site.port}`;
other = `http://localhost:${site.port}`;
const provider = new LocalLeaseProvider({ warmPoolSize: 0, maxConcurrent: 1 });
let session: RuntimeSession;
let end: () => Promise<unknown>;
beforeAll(async () => {
  const lease = provider.acquire({
    principalId: "editors",
    renderProfile: { mode: "headless-new", viewport: { width: 1000, height: 700 } },
    egressPolicy: { allowLoopbackOrigins: [origin, other] },
    deadlineMs: Date.now() + 120_000,
  });
  session = new RuntimeSession((await lease.ready).control);
  end = () => lease.end("completed");
}, 60_000);
afterAll(async () => {
  await session?.close();
  await end?.();
  await provider.close();
  await site.stop(true);
});
const page = async (fn: string) => (await session.act({ op: "eval", fn })).value;

describe("fill on an editor", () => {
  test("replaces all that a script holds, also what is not in view", async () => {
    await session.goto(`${origin}/scripted`);
    for (const value of TEXTS)
      for (const humanize of value.length < 20 ? [false, { speed: 4 }] : [false]) {
        const receipt = await session.act({ op: "fill", target: "#ed", value }, { humanize });
        expect(await page(`() => document.getElementById("ed").dataset.doc`)).toBe(value);
        expect(receipt).toMatchObject({ ok: true, effect: "confirmed", evidence: { valueReadback: value } });
      }
  }, 60_000);

  test("replaces what is in a plain one, found by its name, and nothing around it", async () => {
    await session.goto(`${origin}/plain`);
    for (const value of TEXTS) {
      const target = { role: "textbox", name: "Notes" };
      expect((await session.act({ op: "fill", target, value })).effect).toBe("confirmed");
      const said = String(await page(`() => document.getElementById("ed").innerText`));
      expect(said.replace(/\s+/g, " ").trim()).toBe(value.replace(/\s+/g, " ").trim());
    }
    expect(await page(`() => document.getElementById("other").textContent`)).toBe("Other");
  }, 30_000);

  test("on a paragraph of one leaves the others alone", async () => {
    await session.goto(`${origin}/part`);
    expect((await session.act({ op: "fill", target: "#ed", value: "new" })).effect).toBe("confirmed");
    expect(await page(`() => [...document.querySelectorAll("p")].map((p) => p.textContent).join()`)).toBe(
      "new,second",
    );
  }, 30_000);

  test("in a frame of another site too", async () => {
    await session.goto(`${origin}/framed`);
    const target = { role: "textbox", name: "Notes" };
    expect((await session.act({ op: "fill", target, value: "Two\nlines" })).effect).toBe("confirmed");
    expect((await session.snapshot({ diff: false })).tree).not.toContain("Old");
  }, 30_000);

  test("does not claim what an editor did not take", async () => {
    await session.goto(`${origin}/readonly`);
    const receipt = await session.act({ op: "fill", target: "#ed", value: "new" });
    expect(receipt.effect).toBe("suspected_noop");
    expect(await page(`() => document.getElementById("ed").dataset.doc.startsWith("old 0")`)).toBe(
      true as never,
    );
  }, 30_000);

  test("that drops, changes or moves a line is partial, and the receipt says what is missing", async () => {
    const value = "Pay 10 to Bob\nNot to Eve\nOnly after Friday";
    for (const [name, reason] of [
      ["first", 'text_missing: the editor does not show "Not to Eve" and 1 more of 3 lines'],
      ["gap", 'text_missing: the editor does not show "Not to Eve"'],
      ["amount", 'text_missing: the editor does not show "Pay 10 to Bob"'],
      ["order", "text_missing: the editor shows the lines in another order, or more"],
    ] as const) {
      await session.goto(`${origin}/keeps-${name}`);
      const receipt = await session.act({ op: "fill", target: "#ed", value });
      expect(receipt).toMatchObject({ effect: "partial", evidence: { reason } });
    }
    await session.goto(`${origin}/keeps-wrapped`);
    expect((await session.act({ op: "fill", target: "#ed", value })).effect).toBe("confirmed");
  }, 30_000);

  test("that shows only what is in view confirms nothing about the rest", async () => {
    await session.goto(`${origin}/scripted`);
    const value = Array.from({ length: 90 }, (_, i) => `line ${i}`).join("\n");
    const { effect, evidence } = await session.act({ op: "fill", target: "#ed", value });
    expect(effect).toBe("unverifiable");
    expect(evidence.reason).toStartWith("text_out_of_view: ");
  }, 30_000);
});
