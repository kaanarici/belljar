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
      await endpoint.release();
      // A server keeps what a driver did for review; on this machine the caller is the one who drove.
      if (browser === remote) await session.handoff().resume(undefined, { reviewed: true });
      await session.goto(origin);
      expect((await session.snapshot()).tree).toContain(`${notes.length} notes`);
    }, 60_000);
