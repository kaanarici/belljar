// SPDX-License-Identifier: Apache-2.0
// Every client follows a redirect to another allowed site unless its session says not to.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { startDaemon } from "@belljar/daemon";
import { createFleetRouterServer } from "@belljar/fleet";
import { createBrowser } from "@belljar/sdk";
import { startClients } from "./clients.ts";

const site = (answer: (path: string) => Response) =>
  Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => answer(new URL(req.url).pathname) });
let landings = 0;
const other = site((path) => {
  if (path === "/landed") landings++;
  return new Response("<!doctype html><title>Landed</title>", { headers: { "content-type": "text/html" } });
});
const first = site(() => Response.redirect(`${other.url.origin}/landed`, 302));
const [from, to] = [first.url.origin, other.url.origin];
const landed = `${to}/landed`;
const blocked = "offsite_redirect_blocked";

let clients: ReturnType<typeof startClients>;
beforeAll(() => {
  clients = startClients();
});
afterAll(async () => {
  await clients?.close();
  for (const server of [first, other]) server.stop(true);
});

test("the CLI and MCP follow it", async () => {
  const browse = clients.cli("redirect");
  const cli = await browse("open", from, "--allow", from, "--allow", to, "--json");
  expect(cli).toMatchObject({ code: 0 });
  expect(cli.out).toContain(`"${landed}"`);
  await browse("close");
  const opened = await clients.mcp()("browser_open", { url: from, allow: [from, to] });
  expect(opened.data).toMatchObject({ ok: true, url: landed });
}, 60_000);

test("Python and Go follow it, and keep a false", async () => {
  landings = 0;
  const python = await clients.python(`
for egress in (None, {"followOffsiteRedirects": False}):
    with browser.open(allow=["${from}", "${to}"], egress=egress) as session:
        nav = session.goto("${from}", raise_on_refusal=False)
        print(nav["finalUrl"], nav["receipt"].get("refusalReason"))`);
  expect(python).toMatchObject({ code: 0, out: `${landed} None\n${from} ${blocked}\n` });
  const go = await clients.go(`
	for _, egress := range []map[string]any{nil, {"followOffsiteRedirects": false}} {
		session, err := browser.Open(ctx, belljar.OpenOptions{Allow: []string{"${from}", "${to}"}, Egress: egress})
		check(err)
		nav, _ := session.Goto(ctx, "${from}", nil)
		fmt.Println(nav["finalUrl"], nav["receipt"].(map[string]any)["refusalReason"])
		session.Close(ctx, "")
	}`);
  expect(go).toMatchObject({ code: 0, out: `${landed} <nil>\n${from} ${blocked}\n` });
  expect(landings).toBe(2);
}, 90_000);

test("TypeScript does the same locally, through a server and through a router, and so do its forks", async () => {
  const [key, capacityKey] = ["bj_redirect_api_key_1234567890", "bj_redirect_cap_key_1234567890"];
  const node = startDaemon({
    nodeId: "redirects",
    hostname: "127.0.0.1",
    port: 0,
    localProviderOptions: { warmPoolSize: 0, maxConcurrent: 2 },
    apiKeys: [{ keyId: "k", key, principalId: "tenant", allowAnyLoopback: true }],
    capacityReaderKeys: [capacityKey],
  });
  const router = createFleetRouterServer({
    hostname: "127.0.0.1",
    port: 0,
    intentsDbPath: ":memory:",
    keyring: { activeKid: "r", keys: { r: "ab".repeat(32) } },
    authTokens: [{ key, principalId: "tenant" }],
    nodes: [{ nodeId: "redirects", origin: node.origin, capacityKey }],
  });
  const routed = createBrowser({ endpoint: router.origin, apiKey: key });
  try {
    await router.router.pool.pollAllNow();
    for (const browser of [clients.sdk("local"), clients.sdk("server"), routed]) {
      landings = 0;
      const open = await browser.open({ allow: [from, to] });
      expect((await open.goto(from)).finalUrl).toBe(landed);
      await open.close();
      const strict = await browser.open({
        allow: [from, to],
        egressPolicy: { followOffsiteRedirects: false },
      });
      await expect(strict.goto(from)).rejects.toMatchObject({ reason: blocked });
      await strict.goto(to);
      await expect(strict.fork(1, { egressPolicy: { followOffsiteRedirects: true } })).rejects.toThrow(
        /followOffsiteRedirects/,
      );
      const [fork] = await strict.fork(1, {
        egressPolicy: { allowLoopbackOrigins: [from, to] },
      });
      await expect(fork?.goto(from)).rejects.toMatchObject({ reason: blocked });
      await fork?.close();
      await strict.close();
      expect(landings).toBe(1);
    }
  } finally {
    await routed.close();
    await router.close();
    await node.close();
  }
}, 90_000);
