// SPDX-License-Identifier: Apache-2.0
// What a person types on the review page arrives whole and in order, however uneven their connection is.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { type BelljarBrowser, createBrowser } from "@belljar/sdk";

let site: Bun.Server<undefined>;
let browser: BelljarBrowser;
beforeAll(async () => {
  site = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () =>
      new Response(
        "<body style='margin:0'><textarea aria-label=Note style='width:100vw;height:90vh'></textarea>",
        { headers: { "content-type": "text/html" } },
      ),
  });
  browser = await createBrowser();
}, 30_000);
afterAll(async () => {
  await browser?.close();
  await site?.stop(true);
});

/** The person's connection to the review page. `hold` keeps an input under way, or loses it by throwing. */
function connection(link: string, hold: (nth: number) => Promise<unknown>) {
  const { origin, pathname, hash } = new URL(link);
  let inputs = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(req) {
      const { pathname: path } = new URL(req.url);
      const body = req.method === "POST" ? await req.text() : undefined;
      if (path.endsWith("/input")) await hold(inputs++);
      const headers = new Headers(req.headers);
      headers.delete("host");
      return fetch(`${origin}${path}`, { method: req.method, headers, body, signal: req.signal });
    },
    error: () => new Response("lost", { status: 502 }),
  });
  return { url: `${server.url.origin}${pathname}${hash}`, [Symbol.dispose]: () => void server.stop(true) };
}

/** A person opens the review link in their own browser, clicks into the note and types. */
async function review(typed: string, hold: (nth: number) => Promise<unknown>) {
  const session = await browser.open({ allow: [site.url.origin] });
  await session.goto(site.url.href);
  const live = await session.openLiveView({ mode: "interactive" });
  const link = connection(live.url, hold);
  const person = await browser.open({ allow: [new URL(link.url).origin] });
  await person.goto(link.url);
  await person.act({ op: "waitFor", selector: "#v[src]" });
  await person.act({ op: "click", target: "#v" });
  await person.act({ op: "type", target: "#v", text: typed });
  return {
    person,
    giveBack: () => person.act({ op: "click", target: { role: "button", name: "Resume" } }),
    note: async () => (await session.snapshot()).tree,
    async [Symbol.asyncDispose]() {
      link[Symbol.dispose]();
      await Promise.all([person.close(), session.close()]);
    },
  };
}

test("letters arrive in the order they were typed, and all of them before control goes back", async () => {
  const typed = "Kim, 928 417";
  await using it = await review(typed, (nth) => Bun.sleep(nth % 2 ? 0 : 150));
  await it.giveBack();
  await it.person.act({ op: "waitFor", text: "Control returned" });
  expect(await it.note()).toContain(typed);
}, 60_000);

test("a letter that got lost is said, and control stays until the person has looked", async () => {
  // The click is the first input. The connection breaks under the letters after it, once Resume is pressed.
  const { promise: pressed, resolve: press } = Promise.withResolvers<void>();
  await using it = await review("Kim", async (nth) => {
    if (nth !== 1) return;
    await pressed;
    throw new Error("the connection broke");
  });
  await it.giveBack();
  press();
  await it.person.act({
    op: "waitFor",
    text: "Some input may not have arrived. Check the page, then press again",
  });
  expect((await it.person.snapshot()).tree).not.toContain("Control returned");
  await it.giveBack();
  await it.person.act({ op: "waitFor", text: "Control returned" });
}, 60_000);
