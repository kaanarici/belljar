// SPDX-License-Identifier: Apache-2.0
// Real Chrome finds a site's structured source; plain HTTP then reads all of it with no browser running.
// The site holds the answer key and three traps: a decoy feed, an analytics endpoint, and a required header.
import { afterAll, expect, test } from "bun:test";
import { createBrowser } from "@belljar/sdk";

const PAGE_SIZE = 10;
const answer = Array.from({ length: 57 }, (_, i) => ({
  sku: `SKU-${1000 + i * 7}`,
  name: `${["Lamp", "Çay bardağı", "Désk", "Stool"][i % 4]} ${i + 1}`,
  cents: i % 9 === 4 ? null : 500 + ((i * 7919) % 90_000),
}));
const site = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/api/catalog") {
      if (req.headers.get("x-storefront") !== "web")
        return Response.json({ error: "storefront" }, { status: 400 });
      const start = (Number(url.searchParams.get("page")) - 1) * PAGE_SIZE;
      return Response.json({ total: answer.length, items: answer.slice(start, start + PAGE_SIZE) });
    }
    if (url.pathname === "/api/featured")
      return Response.json({ items: answer.slice(0, 6).map((p) => ({ name: p.name, cents: 1 })) });
    if (url.pathname === "/collect") return Response.json({ ok: true });
    return new Response(
      `<!doctype html><title>Shop</title><ul id="list"></ul><button id="more">Load more</button><script>
let page = 0;
async function more() {
  const res = await fetch("/api/catalog?page=" + ++page, { headers: { "x-storefront": "web" } });
  for (const p of (await res.json()).items) list.append(Object.assign(document.createElement("li"), { textContent: p.name }));
  document.title = "page " + page;
  fetch("/collect", { method: "POST", body: "{}" });
}
const list = document.getElementById("list");
document.getElementById("more").onclick = more;
fetch("/api/featured").then(more);
</script>`,
      { headers: { "content-type": "text/html; charset=utf-8" } },
    );
  },
});
afterAll(() => site.stop(true));

test("a source found in the browser returns every row over plain HTTP", async () => {
  const { origin } = site.url;
  const browser = createBrowser();
  try {
    const session = await browser.open({
      allow: [origin],
      egressPolicy: { allowLoopbackOrigins: [origin] },
    });
    await session.goto(`${origin}/`);
    const loaded = async (page: number) => {
      const deadline = Date.now() + 10_000;
      for (;;) {
        const snap = await session.snapshot({ diff: false });
        if (snap.title === `page ${page}`) return snap;
        if (Date.now() > deadline) throw new Error(`page ${page} never loaded`);
        await Bun.sleep(50);
      }
    };
    const more = (await loaded(1)).find({ role: "button", name: "Load more" });
    if (!more) throw new Error("no Load more button");
    await session.act({ op: "click", target: more }, { throwOnRefusal: true });
    const { tree } = await loaded(2);
    const shown = answer.filter((p) => tree.includes(p.name)).map((p) => p.name);
    expect(shown.length).toBeGreaterThanOrEqual(2 * PAGE_SIZE);

    const bodies = (pathname: string) =>
      JSON.stringify(
        session
          .apiExchanges()
          .filter((x) => x.pathname === pathname)
          .map((x) => x.responseBody),
      );
    const sources = (await session.exportApiSpec()).endpoints.filter((e) => {
      const body = bodies(new URL(e.urlTemplate).pathname);
      return shown.slice(0, 2 * PAGE_SIZE).every((name) => body.includes(name));
    });
    expect(sources.map((e) => new URL(e.urlTemplate).pathname)).toEqual(["/api/catalog"]);
    await browser.close();

    const rows: unknown[] = [];
    for (let page = 1; rows.length < answer.length && page < 10; page++) {
      const url = new URL(sources[0]?.sampleUrl ?? "");
      url.searchParams.set("page", String(page));
      const res = await fetch(url, { headers: sources[0]?.replayHeaders });
      expect(res.status).toBe(200);
      rows.push(...((await res.json()) as { items: unknown[] }).items);
    }
    expect(rows).toEqual(answer);
  } finally {
    await browser.close();
  }
}, 60_000);
