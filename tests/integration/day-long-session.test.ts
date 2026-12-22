// SPDX-License-Identifier: Apache-2.0
// Every client can ask for a day, is refused more in words, and a server's own lower limit still holds.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { startDaemon } from "@belljar/daemon";
import { createFleetRouterServer } from "@belljar/fleet";
import { createBrowser } from "@belljar/sdk";
import { startClients } from "./clients.ts";

const DAY = 24 * 60 * 60_000;
const TOO_LONG = "at most 24 hours";
const site = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: () =>
    new Response("<!doctype html><title>Day</title>", { headers: { "content-type": "text/html" } }),
});
const origin = site.url.origin;
let clients: ReturnType<typeof startClients>;
beforeAll(() => {
  clients = startClients();
});
afterAll(async () => {
  await clients?.close();
  site.stop(true);
});
const lastsADay = (ms: number) => {
  expect(ms).toBeGreaterThan(DAY - 60_000);
  expect(ms).toBeLessThanOrEqual(DAY);
};

for (const where of ["local", "server"] as const) {
  test(`TypeScript, ${where}`, async () => {
    const browser = clients.sdk(where);
    const session = await browser.open({ allow: [origin], ttlMs: DAY });
    lastsADay(session.lease.deadlineMs - Date.now());
    // The day holds for what the session hands out, not only for the session.
    const driver = await session.openCdpEndpoint({ role: "observer", ttlMs: DAY });
    lastsADay(driver.expiresAtMs - Date.now());
    await driver.close();
    await session.close();
    await expect(browser.open({ allow: [origin], ttlMs: DAY + 1 })).rejects.toThrow(TOO_LONG);
    await expect(browser.open({ allow: [origin], deadlineMs: Date.now() + 2 * DAY })).rejects.toThrow(
      TOO_LONG,
    );
  }, 60_000);
}

test("shell", async () => {
  const cli = clients.cli("day");
  const opened = await cli("open", origin, "--ttl-ms", String(DAY), "--json");
  expect(opened).toMatchObject({ code: 0 });
  lastsADay(JSON.parse((await cli("status", "--json")).out).expiresInMs);
  expect((await cli("close")).code).toBe(0);
  const refused = await cli("open", origin, "--ttl-ms", String(DAY + 1));
  expect(refused.code).not.toBe(0);
  expect(refused.err + refused.out).toContain(TOO_LONG);
}, 60_000);

test("MCP", async () => {
  const call = clients.mcp();
  const opened = await call("browser_open", { url: origin, allow: [origin], ttlMs: DAY });
  lastsADay(opened.data.expiresInMs);
  await call("browser_close", { sessionId: opened.data.sessionId });
  expect((await call("browser_open", { url: origin, allow: [origin], ttlMs: DAY + 1 })).isError).toBe(true);
}, 60_000);

test("Python", async () => {
  const ran = await clients.python(`
with browser.open(allow=["${origin}"], ttl_ms=${DAY}) as session:
    print(session.goto("${origin}")["receipt"]["outcome"])
try:
    browser.open(allow=["${origin}"], ttl_ms=${DAY + 1})
except belljar.BelljarHttpError as error:
    print("${TOO_LONG}" in str(error))`);
  expect(ran).toMatchObject({ code: 0, out: "ok\nTrue\n" });
}, 60_000);

test("Go", async () => {
  const ran = await clients.go(
    `
	session, err := browser.Open(ctx, belljar.OpenOptions{Allow: []string{"${origin}"}, TTLMs: ${DAY}})
	check(err)
	_, err = session.Goto(ctx, "${origin}", nil)
	check(err)
	check(session.Close(ctx, "completed"))
	_, err = browser.Open(ctx, belljar.OpenOptions{Allow: []string{"${origin}"}, TTLMs: ${DAY + 1}})
	fmt.Println(strings.Contains(err.Error(), "${TOO_LONG}"))`,
    {},
    ["strings"],
  );
  expect(ran).toMatchObject({ code: 0, out: "true\n" });
}, 120_000);

test("a router passes the day on, and both a refusal and a server's lower limit come back in words", async () => {
  const key = "belljar_sk_day_long_router_0123456789";
  const capacityKey = "capacity-key-day-long-0123456789";
  const limited = startDaemon({
    port: 0,
    apiKeys: [
      { keyId: "k", principalId: "p", key, capabilityCeiling: "full", allowAnyLoopback: true },
      { keyId: "l", principalId: "q", key: `${key}_low`, capabilityCeiling: "full", maxTtlMs: 10 * 60_000 },
    ],
    capacityReaderKeys: [capacityKey],
  });
  const router = createFleetRouterServer({
    nodes: [{ nodeId: limited.nodeId, origin: limited.origin, capacityKey }],
    routeSecret: "day-long-route-secret-of-32-bytes!",
    intentsDbPath: ":memory:",
    authTokens: [
      { key, principalId: "p", keyId: "k" },
      { key: `${key}_low`, principalId: "q", keyId: "l" },
    ],
  });
  try {
    await router.router.pool.pollAllNow();
    const browser = createBrowser({ endpoint: router.origin, apiKey: key });
    const session = await browser.open({ allow: [origin], ttlMs: DAY });
    lastsADay(session.lease.deadlineMs - Date.now());
    await session.goto(origin);
    await session.close();
    const post = (apiKey: string, ttlMs: number) =>
      fetch(`${router.origin}/v1/leases`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiKey}`,
          "content-type": "application/json",
          "idempotency-key": crypto.randomUUID(),
        },
        body: JSON.stringify({ ttlMs }),
      }).then(async (res) => ({ status: res.status, ...(await res.json()) }));
    expect(await post(key, DAY + 1)).toMatchObject({
      status: 400,
      error: { reason: "invalid_ttlMs", message: expect.stringContaining(TOO_LONG) },
    });
    expect(await post(`${key}_low`, 11 * 60_000)).toMatchObject({
      status: 400,
      error: {
        reason: "ttl_exceeds_policy_ceiling",
        message: expect.stringContaining("at most 10 minutes"),
      },
    });
  } finally {
    await router.close();
    await limited.close();
  }
}, 60_000);
