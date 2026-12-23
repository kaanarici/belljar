// SPDX-License-Identifier: Apache-2.0
// Every client can ask for a day, on its own or through a router, and is told in words that more is too long.
// A session nobody uses ends long before that; one that somebody uses, in any way, does not.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMcpHandler } from "@belljar/cli";
import { startDaemon } from "@belljar/daemon";
import { startRouter } from "@belljar/fleet";
import { type BrowserSession, createBrowser } from "@belljar/sdk";
import { spawned } from "../../packages/cli/test/cli-harness.ts";
import { Daemon, KEY, until } from "../../packages/daemon/test/harness.ts";
import { buildGo, CLIENTS } from "../../packages/sdk/test/clients.ts";

const DAY = 24 * 60 * 60_000;
const TOO_LONG = "at most 24 hours";
const NOBODY = "nobody used it for 30 minutes";
const IDLE = 2_500;
const SERVICE = "service-token-0123456789";
const site = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: () => new Response("<title>Day</title>", { headers: { "content-type": "text/html" } }),
});
const { origin } = site.url;
const home = mkdtempSync(join(tmpdir(), "belljar-day-"));
beforeAll(buildGo, 300_000);
afterAll(() => {
  site.stop(true);
  rmSync(home, { recursive: true, force: true });
});
const lastsADay = (ms = 0) => {
  expect(ms).toBeGreaterThan(DAY - 60_000);
  expect(ms).toBeLessThanOrEqual(DAY);
};

/** `belljar browse`, on a daemon that it starts itself. */
const shell = async (idleMs: number, ...args: string[]) => {
  const env = { BELLJAR_HOME: home, BELLJAR_TEST_IDLE_MS: String(idleMs), BELLJAR_DAEMON_IDLE_MS: "3000" };
  const { code, stdout, stderr } = await spawned(["browse", ...args], env);
  return { code, said: stdout + stderr };
};
function mcp() {
  const local = { warmPoolSize: 0, maxConcurrent: 1 };
  const handler = createMcpHandler({ allowLoopbackEgress: true, createBrowser: () => createBrowser(local) });
  const call = async (name: string, args: object = {}) => {
    const params = { name, arguments: args };
    const reply = await handler.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params });
    const { content, isError = false } = (
      reply as { result: { content: { text: string }[]; isError?: true } }
    ).result;
    return { isError, text: content[0]?.text ?? "" };
  };
  return { call, [Symbol.asyncDispose]: () => handler.close() };
}

describe("a day", () => {
  test("is what every client can ask a router for, and no more", async () => {
    await using daemon = new Daemon({ routerServiceTokens: [{ token: SERVICE, allowAnyLoopback: true }] });
    const router = startRouter({
      nodes: [{ nodeId: "node-1", origin: daemon.server.origin }],
      apiKeys: [{ keyId: "a", key: KEY, principalId: "tenant-a" }],
      routeSecret: "s".repeat(32),
      intentsDb: ":memory:",
      capacityKey: "capacity-key",
      nodeServiceToken: SERVICE,
    });
    await router.ready;
    try {
      for (const [name, connect] of CLIENTS) {
        const client = connect(router.origin, origin);
        expect({ name, ...(await client.tell(`open-for ${DAY}`)) }).toMatchObject({ name, ok: true });
        lastsADay(([...daemon.browsers.leases.values()].at(-1)?.spec.deadlineMs ?? 0) - Date.now());
        expect(await client.tell("end")).toMatchObject({ ok: true });
        expect((await client.tell(`open-for ${DAY + 1}`)).error).toContain(TOO_LONG);
        await client.stop();
      }
    } finally {
      await router.close();
    }
  }, 30_000);

  test("is told in the server's own words when an operator allows less", async () => {
    const less = { token: SERVICE, maxTtlMs: 10 * 60_000 };
    await using daemon = new Daemon({ routerServiceTokens: [less] });
    const router = startRouter({
      nodes: [{ nodeId: "node-1", origin: daemon.server.origin }],
      apiKeys: [{ keyId: "a", key: KEY, principalId: "tenant-a" }],
      routeSecret: "s".repeat(32),
      intentsDb: ":memory:",
      capacityKey: "capacity-key",
      nodeServiceToken: SERVICE,
    });
    await router.ready;
    try {
      const browser = createBrowser({ endpoint: router.origin, apiKey: KEY });
      const opening = browser.open({ allow: [], ttlMs: 11 * 60_000 });
      await expect(opening).rejects.toThrow("at most 10 minutes");
    } finally {
      await router.close();
    }
  });

  test("holds for a browser in this process, and for what its session hands out", async () => {
    const browser = createBrowser({ warmPoolSize: 0 });
    try {
      const session = await browser.open({ allow: [origin], ttlMs: DAY });
      lastsADay(session.lease.deadlineMs - Date.now());
      const driver = await session.openCdpEndpoint({ role: "observer", ttlMs: DAY });
      lastsADay(driver.expiresAtMs - Date.now());
      const later = { allow: [origin], deadlineMs: Date.now() + 2 * DAY };
      await expect(browser.open(later)).rejects.toThrow(TOO_LONG);
      await expect(browser.open({ allow: [origin], ttlMs: DAY + 1 })).rejects.toThrow(TOO_LONG);
    } finally {
      await browser.close();
    }
  }, 60_000);
});

// Each has a server or a browser of its own, so they need not wait for each other.
describe("nobody uses it", () => {
  beforeAll(() => {
    process.env.BELLJAR_TEST_IDLE_MS = String(IDLE);
  });
  afterAll(() => {
    delete process.env.BELLJAR_TEST_IDLE_MS;
  });

  test.each(["local", "daemon"])(
    "%s: calls, a silent driver, a viewer and an open review each keep a session, and then nothing does",
    async (where) => {
      const local = { warmPoolSize: 0, maxConcurrent: 1 };
      const apiKeys = [{ keyId: "a", key: KEY, principalId: "a", allowAnyLoopback: true }];
      const daemon = where === "daemon" ? startDaemon({ nodeId: "n", apiKeys, local }) : undefined;
      const browser = createBrowser(daemon ? { endpoint: daemon.origin, apiKey: KEY } : local);
      try {
        const session: BrowserSession = await browser.open({ allow: [origin], ttlMs: DAY });
        const survives = async () => {
          await Bun.sleep(2 * IDLE);
          expect(await session.isOver()).toBe(false);
        };
        await session.goto(origin);
        for (let i = 0; i < 5; i++) {
          await Bun.sleep(IDLE / 2);
          expect((await session.snapshot()).title).toBe("Day");
        }

        // So does waiting for a download, also for one that does not come.
        await expect(session.waitForDownload(2 * IDLE)).rejects.toThrow("no new download");
        expect(await session.isOver()).toBe(false);

        const { wsUrl, headers } = await session.openCdpEndpoint({ role: "observer", ttlMs: DAY });
        const driver = new WebSocket(wsUrl, { headers } as never);
        await new Promise((resolve, reject) => Object.assign(driver, { onopen: resolve, onerror: reject }));
        await survives();
        driver.close();

        const { streamUrl, token } = await session.openLiveView({ mode: "watch", ttlMs: DAY });
        const leave = new AbortController();
        const authorization = `Bearer ${token}`;
        const stream = await fetch(streamUrl, { headers: { authorization }, signal: leave.signal });
        expect(stream.status).toBe(200);
        // A viewer that stops reading is cut off, and so is not one.
        const watched = stream.arrayBuffer().catch(() => {});
        await survives();
        leave.abort();
        await watched;

        // Nobody has opened the link yet: the person was asked, and may still come.
        const review = await session.openLiveView({ mode: "interactive", ttlMs: 60_000 });
        await survives();
        await review.close();

        await until(() => session.isOver(), IDLE + 5_000);
        await expect(session.snapshot()).rejects.toThrow(NOBODY);
        await expect(session.goto(origin)).rejects.toMatchObject({ reason: "idle_expired" });
        expect(await session.close()).toMatchObject({ reason: "idle_expired" });
      } finally {
        await browser.close();
        await daemon?.close();
      }
    },
    90_000,
  );

  test("MCP asks for a day, says why it ended, and does not count it any more", async () => {
    await using client = mcp();
    const { call } = client;
    const at = { url: origin, allow: [origin] };
    const opened = JSON.parse((await call("browser_open", { ...at, ttlMs: DAY })).text);
    lastsADay(opened.expiresInMs);
    await Bun.sleep(IDLE + 1_000);
    const late = await call("browser_snapshot", { sessionId: opened.sessionId });
    expect(late.isError).toBe(true);
    expect(late.text).toContain("session_expired");
    expect(late.text).toContain(NOBODY);
    expect(JSON.parse((await call("browser_sessions")).text)).toEqual([]);
    // It has room for one.
    expect((await call("browser_open", at)).isError).toBe(false);
    expect((await call("browser_open", { ...at, ttlMs: DAY + 1 })).isError).toBe(true);
  }, 60_000);

  test("the shell asks for a day, says why it ended, and has its name free again", async () => {
    const open = (...more: string[]) => shell(IDLE, "open", origin, ...more);
    expect((await open("--ttl-ms", String(DAY + 1))).said).toContain(TOO_LONG);
    expect((await open("--ttl-ms", String(DAY))).code).toBe(0);
    lastsADay(JSON.parse((await shell(IDLE, "status", "--json")).said).expiresInMs);
    await Bun.sleep(IDLE + 1_000);
    expect((await shell(IDLE, "snapshot")).said).toContain(NOBODY);
    expect((await open()).code).toBe(0);
    await Bun.sleep(IDLE + 1_000);
    // Nobody heard of this one's end, and the time it asked for is not over.
    expect((await open()).code).toBe(0);
    expect((await shell(IDLE, "close")).code).toBe(0);
  }, 90_000);
});
