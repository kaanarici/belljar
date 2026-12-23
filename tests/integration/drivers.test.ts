// SPDX-License-Identifier: Apache-2.0
// Playwright and Puppeteer, as their makers ship them, drive a session of ours, and then hand it back.
import { afterAll, expect, test } from "bun:test";
import { startDaemon } from "@belljar/daemon";
import { createBrowser } from "@belljar/sdk";
import { chromium } from "playwright-core";
import puppeteer from "puppeteer-core";
import { KEY } from "../../packages/daemon/test/harness.ts";

const notes: string[] = [];
const site = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    if (request.method === "POST") notes.push((await request.formData()).get("note") as string);
    if (new URL(request.url).pathname === "/login")
      return new Response(
        `<title>Sign in</title><form><input type="password" aria-label="Password"></form>`,
        {
          headers: { "content-type": "text/html" },
        },
      );
    const page = `<title>Notes</title><form method="post"><input name="note" aria-label="Note"><button>Send</button></form>
      <p>${notes.length} notes`;
    return new Response(page, { headers: { "content-type": "text/html" } });
  },
});
const origin = site.url.origin;
const daemon = startDaemon({
  nodeId: "n",
  apiKeys: [{ keyId: "a", key: KEY, principalId: "tenant-a", allowAnyLoopback: true }],
  local: { warmPoolSize: 0, maxConcurrent: 2 },
});
const local = createBrowser({ warmPoolSize: 0 });
const remote = createBrowser({ endpoint: `http://127.0.0.1:${daemon.port}`, apiKey: KEY });
afterAll(async () => {
  await Promise.all([local.close(), remote.close()]);
  await daemon.close();
  await site.stop(true);
});

interface Endpoint {
  readonly wsEndpoint: string;
  readonly headers: Readonly<Record<string, string>>;
}

const TAKE_BACK = "session.handoff().resume(undefined, { reviewed: true })";

/** Each sends a note from a tab of its own, and leaves without ending the browser. */
const DRIVERS = {
  async Playwright({ wsEndpoint, headers }: Endpoint, note: string) {
    const browser = await chromium.connectOverCDP(wsEndpoint, { headers });
    const page = await browser.contexts()[0]!.newPage();
    page.setDefaultTimeout(10_000);
    const thanks = page.getByText(`${notes.length + 1} notes`);
    await page.goto(origin);
    await page.getByRole("textbox", { name: "Note" }).fill(note);
    await page.getByRole("button", { name: "Send" }).click();
    await thanks.waitFor();
    await browser.close();
  },
  async Puppeteer({ wsEndpoint, headers }: Endpoint, note: string) {
    const browser = await puppeteer.connect({ browserWSEndpoint: wsEndpoint, headers: { ...headers } });
    const page = await browser.newPage();
    await page.goto(origin);
    await page.type("input", note);
    await Promise.all([page.waitForNavigation(), page.click("button")]);
    await browser.disconnect();
  },
};

for (const [where, browser] of Object.entries({ "on this machine": local, "on a server": remote }))
  for (const [name, drive] of Object.entries(DRIVERS))
    test(`${name} drives a session ${where}`, async () => {
      await using session = await browser.open({ allow: [origin] });
      await session.goto(origin);
      const endpoint = await session.attach({ compatibility: "playwright" });
      const note = `${name} ${where}`;
      await drive(endpoint, note);
      expect(notes.filter((sent) => sent === note)).toHaveLength(1);
      // The look is part of it: what comes back is the page as the driver left it.
      const { tree, diffMode } = await endpoint.release();
      expect([diffMode, tree.includes(`${notes.length} notes`)]).toEqual(["full", true]);
      await session.goto(origin);
      expect((await session.snapshot()).tree).toContain(`${notes.length} notes`);
    }, 60_000);

/** Sends one command the way a driver does, and waits for its answer or for the end of the socket. */
function send(url: string, token: string, method: string, params: object = {}) {
  const socket = new WebSocket(url, { headers: { authorization: `Bearer ${token}` } } as never);
  const closed = new Promise((resolve) => socket.addEventListener("close", resolve, { once: true }));
  const answered = new Promise<void>((resolve) =>
    socket.addEventListener("message", ({ data }) => {
      if (JSON.parse(String(data)).id === 1) resolve();
    }),
  );
  socket.addEventListener("open", () => socket.send(JSON.stringify({ id: 1, method, params })));
  return { answered, closed, leave: () => socket.close() };
}

for (const [where, browser] of Object.entries({ "on this machine": local, "on a server": remote })) {
  test(`a driver that only looked gives control back ${where}`, async () => {
    await using session = await browser.open({ allow: [origin] });
    await session.goto(origin);
    const { wsUrl, token, release } = await session.attach();
    await send(wsUrl, token, "Page.getFrameTree").answered;
    await release();
    await session.goto(origin);
  }, 30_000);

  test(`a driver whose time ran out after it acted has to be looked at ${where}`, async () => {
    await using session = await browser.open({ allow: [origin] });
    await session.goto(origin);
    const { wsUrl, token, release } = await session.attach({ ttlMs: 1_500 });
    await send(wsUrl, token, "Input.dispatchKeyEvent", { type: "keyDown", key: "Tab" }).closed;
    await Bun.sleep(300);
    const busy = { reason: "controller_busy", message: expect.stringContaining(TAKE_BACK) };
    await expect(session.goto(origin)).rejects.toMatchObject(busy);
    await expect(session.act({ op: "press", key: "Tab" })).rejects.toMatchObject(busy);
    // Whoever lent control may still ask for it.
    await release();
    await session.goto(origin);
  }, 30_000);

  test(`a driver that lost its connection keeps control until release() ${where}`, async () => {
    await using session = await browser.open({ allow: [origin] });
    await session.goto(origin);
    const { wsUrl, token, release } = await session.attach();
    const driver = send(wsUrl, token, "Page.navigate", { url: `${origin}/?driven` });
    await driver.answered;
    driver.leave();
    await driver.closed;
    await expect(session.goto(origin)).rejects.toMatchObject({ reason: "controller_busy" });
    expect((await release()).url).toBe(`${origin}/?driven`);
    await session.goto(origin);
  }, 30_000);

  test(`release() takes nothing from a person who holds the page by then ${where}`, async () => {
    await using session = await browser.open({ allow: [origin] });
    await session.goto(origin);
    const { wsUrl, token, release } = await session.attach({ ttlMs: 1_000 });
    await send(wsUrl, token, "Input.dispatchKeyEvent", { type: "keyDown", key: "Tab" }).closed;
    await Bun.sleep(300);
    await session.handoff().resume(undefined, { reviewed: true });
    await session.handoff().pause();
    await release();
    expect(session.handoff().state).toBe("paused_for_human");
    await expect(session.goto(origin)).rejects.toMatchObject({ reason: "controller_busy" });
  }, 30_000);

  test(`a hook that drives the page and says to go on needs no other review ${where}`, async () => {
    await using session = await browser.open({ allow: [origin] });
    session.use({
      onGate: async (gate) => {
        const { wsUrl, token, close } = await gate.openCdpEndpoint();
        await send(wsUrl, token, "Page.navigate", { url: `${origin}/` }).answered;
        await close();
        return gate.continue();
      },
    });
    await session.goto(`${origin}/login`);
    await session.act({ op: "waitFor", text: "notes" });
    await session.goto(origin);
  }, 30_000);
}
