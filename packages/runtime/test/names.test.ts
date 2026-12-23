// SPDX-License-Identifier: Apache-2.0
// Which control a name means, on a page that is still making its controls.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { attachSnapshotHelpers } from "@belljar/contracts";
import { LocalLeaseProvider } from "@belljar/engine";
import { RuntimeSession } from "../src/index.ts";

/** The names in which `query` is found, however short it is. */
const found = (query: string, ...names: string[]) => {
  const nodes = Object.fromEntries(
    names.map((name, i) => [`@e${i}`, { ref: `@e${i}`, role: "button", tag: "button", name }]),
  );
  return attachSnapshotHelpers({ nodes })
    .findAll({ name: query })
    .map(({ name }) => name);
};

test("a part of a name is whole words of it", () => {
  expect(found("OK", "Book now", "OK, go", "Cookies", "It is ok")).toEqual(["OK, go", "It is ok"]);
  expect(found("Delete", "Delete account", "Undelete", "Deleted", "Delete…")).toEqual([
    "Delete account",
    "Delete…",
  ]);
  expect(found("sign in", "Sign  in with Google", "Design in blue")).toEqual(["Sign  in with Google"]);
  expect(found("(3)", "Inbox (3)", "Inbox (33)")).toEqual(["Inbox (3)"]);
  expect(found("$5", "Pay $5", "Pay $50")).toEqual(["Pay $5"]);
  // No spaces between words here.
  expect(found("送信", "今すぐ送信する", "削除")).toEqual(["今すぐ送信する"]);
});

test("letters are the same however they are written", () => {
  expect(found("iptal", "İPTAL", "IPTAL")).toEqual(["İPTAL", "IPTAL"]);
  expect(found("GİRİŞ YAP", "Giriş yap")).toEqual(["Giriş yap"]);
  expect(found("ışık", "IŞIK")).toEqual(["IŞIK"]);
  expect(found("Cafe\u0301", "Café")).toEqual(["Café"]);
  expect(found("Café", "Cafe\u0301 menu")).toEqual(["Cafe\u0301 menu"]);
});

const PAGE = (late: string) => `<!doctype html><meta charset="utf-8"><title>Names</title>
<script>const add = (name) => { const b = document.createElement("button"); b.textContent = name;
  b.onclick = () => { document.title = name; }; document.body.append(b); };</script>
<body><p>Apple <button onclick="document.title='apple'">Remove</button></p>
<p>Pear <button onclick="document.title='pear'">Remove</button></p>
<script>add("Delete account"); ${late}</script>`;
const site = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: ({ url }) =>
    new Response(PAGE(url.endsWith("/late") ? `setTimeout(add, 900, "Delete")` : ""), {
      headers: { "content-type": "text/html" },
    }),
});
const provider = new LocalLeaseProvider({ warmPoolSize: 0, maxConcurrent: 1 });
let session: RuntimeSession;
beforeAll(async () => {
  const lease = provider.acquire({
    principalId: "names",
    renderProfile: { mode: "headless-new" },
    egressPolicy: { allowLoopbackOrigins: [site.url.origin] },
    deadlineMs: Date.now() + 120_000,
  });
  session = new RuntimeSession((await lease.ready).control);
}, 60_000);
afterAll(async () => {
  await session?.close();
  await provider.close();
  site.stop(true);
});
const title = async () => (await session.act({ op: "eval", fn: "() => document.title" })).value;

test("the whole name wins, also when it comes a little later", async () => {
  await session.goto(`${site.url.origin}/late`);
  await session.act({ op: "click", target: { name: "Delete" } });
  expect(await title()).toBe("Delete");
  // Where it does not come, the part is taken.
  await session.goto(site.url.origin);
  await session.act({ op: "click", target: { name: "Delete" } });
  expect(await title()).toBe("Delete account");
}, 30_000);

test("those that fit equally are listed with refs that can be used at once", async () => {
  await session.goto(site.url.origin);
  const { effect, error = "" } = await session.act({ op: "click", target: { name: "Remove" } });
  expect(effect).toBe("refused");
  const refs = error.match(/@e\d+/g) ?? [];
  expect(refs).toHaveLength(2);
  await session.act({ op: "click", target: refs[1] ?? "" });
  expect(await title()).toBe("pear");
}, 30_000);
