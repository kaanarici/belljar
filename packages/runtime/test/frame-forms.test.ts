// SPDX-License-Identifier: Apache-2.0
// A form in a frame of another site, such as one for a card: the receipt has to say what became of it.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { LocalLeaseProvider } from "@belljar/engine";
import { RuntimeSession } from "../src/index.ts";

const html = (body: string, status = 200) =>
  new Response(`<!doctype html>${body}`, { status, headers: { "content-type": "text/html; charset=utf-8" } });
const paid: string[] = [];
let [shop, bank] = ["", ""];
const stops: (() => void)[] = [];
const provider = new LocalLeaseProvider({ warmPoolSize: 0, maxConcurrent: 1 });
let session: RuntimeSession;

beforeAll(async () => {
  const forShop = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const { pathname, searchParams } = new URL(request.url);
      if (pathname === "/thanks") return html("<title>Thanks</title><p>Thank you</p>");
      return html(
        `<title>Shop</title><h1>Checkout</h1><iframe title=Payment src="${bank}/?${searchParams}" width=600 height=200></iframe>` +
          `<script>onmessage = () => document.querySelector("iframe").remove()</script>`,
      );
    },
  });
  const forBank = Bun.serve({
    port: 0,
    hostname: "::",
    async fetch(request) {
      const { pathname, searchParams } = new URL(request.url);
      if (request.method === "POST") paid.push(pathname);
      if (pathname === "/slow") await Bun.sleep(400);
      if (pathname === "/broken") return html("<title>Oops</title>Broken", 500);
      if (pathname === "/back") return Response.redirect(`${shop}/thanks`, 303);
      if (pathname === "/nothing") return new Response(null, { status: 204 });
      if (pathname === "/closes") return html("<script>parent.postMessage(1, '*')</script>");
      if (request.method === "POST") return html("<title>Paid</title><h1>Paid</h1>");
      const to = searchParams.get("to") ?? "";
      const more = searchParams.has("top") ? "target=_top" : "";
      return html(
        `<title>Card</title><form method=post action="/${to}" ${more}><input name=card required value="${searchParams.has("empty") ? "" : "4242"}"><button>Pay now</button></form>`,
      );
    },
  });
  shop = `http://127.0.0.1:${forShop.port}`;
  bank = `http://localhost:${forBank.port}`;
  stops.push(
    () => forShop.stop(true),
    () => forBank.stop(true),
  );
  const lease = provider.acquire({
    principalId: "frame-forms",
    renderProfile: { mode: "headless-new", viewport: { width: 1000, height: 700 } },
    egressPolicy: { allowLoopbackOrigins: [shop, bank] },
    deadlineMs: Date.now() + 120_000,
  });
  session = new RuntimeSession((await lease.ready).control);
}, 60_000);
afterAll(async () => {
  await session?.close();
  await provider.close();
  for (const stop of stops) stop();
});

/** Presses the button of the form, which goes to `to`, and says whether the site got it. */
async function pay(to: string, act: { op: "click" } | { op: "press"; key: string } = { op: "click" }) {
  await session.goto(`${shop}/?to=${to}`);
  const target = { role: act.op === "click" ? "button" : "textbox" };
  const before = paid.length;
  const receipt = await session.act({ ...act, target });
  return { receipt, isPaid: paid.length > before };
}

describe("a form sent in a frame of another site", () => {
  test("is confirmed by the document that comes back, whether by click or by key", async () => {
    for (const act of [{ op: "click" }, { op: "press", key: "Enter" }] as const) {
      const { receipt, isPaid } = await pay("paid", act);
      expect(isPaid).toBe(true);
      expect(receipt).toMatchObject({
        ok: true,
        effect: "confirmed",
        evidence: { domMutated: true, urlChanged: true },
        url: `${shop}/?to=paid`,
      });
    }
  }, 30_000);

  test("is waited for while the site takes its time", async () => {
    const { receipt } = await pay("slow");
    expect(receipt).toMatchObject({ ok: true, effect: "confirmed" });
  }, 30_000);

  test("is not confirmed when the site answers with an error", async () => {
    const { receipt, isPaid } = await pay("broken");
    expect(isPaid).toBe(true);
    expect(receipt).toMatchObject({ effect: "suspected_noop", evidence: { reason: "nav_server_rejected" } });
  }, 30_000);

  test("is confirmed when the frame comes back to the shop, or the page takes it away", async () => {
    expect((await pay("back")).receipt.effect).toBe("confirmed");
    expect((await pay("closes")).receipt.effect).toBe("confirmed");
  }, 30_000);

  test("is confirmed when it takes the whole page along", async () => {
    const { receipt } = await pay("paid&top");
    expect(receipt).toMatchObject({ effect: "confirmed", url: `${bank}/paid` });
  }, 30_000);

  test("claims nothing when nothing came back, and nothing was sent when a field is empty", async () => {
    const nothing = await pay("nothing");
    expect(nothing.isPaid).toBe(true);
    expect(nothing.receipt.effect).toBe("unverifiable");
    const empty = await pay("paid&empty");
    expect(empty.isPaid).toBe(false);
    expect(empty.receipt.effect).not.toBe("confirmed");
  }, 30_000);
});
