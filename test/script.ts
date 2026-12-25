// SPDX-License-Identifier: Apache-2.0
// What scripts do with Playwright, for same.test.ts, which runs this in a room and in plain Chrome.
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BrowserContextOptions, Page } from "playwright-core";

/** Runs every case against the site at `start`, with files in `folder`, and returns the result of each. */
export async function tryScripts(page: Page, start: string, folder: string): Promise<Record<string, string>> {
  const browser = page.context().browser();
  if (!browser) throw new Error("No browser");
  const file = (name: string) => join(folder, name);
  const echo = () => page.evaluate(() => fetch("/echo").then((answer) => answer.text()));
  /** Runs `what` in a separate browser context. */
  const apart = async <T>(options: BrowserContextOptions, what: (page: Page) => Promise<T>): Promise<T> => {
    const context = await browser.newContext(options);
    try {
      return await what(await context.newPage());
    } finally {
      await context.close();
    }
  };
  const cases: Record<string, () => Promise<unknown>> = {
    async frames() {
      const button = page.frameLocator("iframe").getByRole("button");
      await button.click();
      return button.textContent();
    },
    shadow: () => page.getByRole("button", { name: "shadow" }).textContent(),
    async keys() {
      await page.locator("#word").pressSequentially("héy");
      await page.keyboard.press("Shift+ArrowLeft");
      await page.keyboard.insertText("漢");
      return page.inputValue("#word");
    },
    select: () => page.selectOption("#choice", "b"),
    async drag() {
      await page.dragAndDrop("#from", "#to");
      return page.textContent("#to");
    },
    async wheel() {
      await page.mouse.move(200, 200);
      await page.mouse.wheel(0, 500);
      await page.waitForFunction(() => scrollY > 0);
      await page.locator("#low").scrollIntoViewIfNeeded();
      return page.evaluate(() => scrollY > 1_000);
    },
    async popup() {
      const [popup] = await Promise.all([page.waitForEvent("popup"), page.getByText("open").click()]);
      await popup.waitForLoadState();
      const title = await popup.title();
      await popup.close();
      return title;
    },
    async upload() {
      writeFileSync(file("one.txt"), "1");
      writeFileSync(file("two.txt"), "22");
      await page.setInputFiles("#file", [file("one.txt"), file("two.txt")]);
      await page.click("form button");
      return page.textContent("#got");
    },
    async uploadFromMemory() {
      await page.setInputFiles("#file", {
        name: "memory.txt",
        mimeType: "text/plain",
        buffer: Buffer.from("three"),
      });
      await page.click("form button");
      return page.textContent("#got");
    },
    async chooser() {
      const [chooser] = await Promise.all([page.waitForEvent("filechooser"), page.click("#file")]);
      await chooser.setFiles(file("one.txt"));
      return page.evaluate(() => document.querySelector<HTMLInputElement>("#file")?.files?.[0]?.name);
    },
    async download() {
      const [download] = await Promise.all([page.waitForEvent("download"), page.click("#get")]);
      await download.saveAs(file("saved.csv"));
      return [download.suggestedFilename(), readFileSync(file("saved.csv"), "utf8")];
    },
    async dialogs() {
      page.once("dialog", (dialog) => dialog.accept("me"));
      const answered = await page.evaluate(() => prompt("name?"));
      return [answered, await page.evaluate(() => confirm("nobody listens"))];
    },
    async pictures() {
      const whole = await page.screenshot({ path: file("a.png"), fullPage: true });
      const part = await page.locator("h1").screenshot();
      return [whole.length > part.length, statSync(file("a.png")).size === whole.length];
    },
    pdf: async () => (await page.pdf()).subarray(0, 4).toString(),
    async route() {
      await page.route("**/echo", (route) => route.fulfill({ body: "made up" }));
      const made = await echo();
      await page.unrouteAll();
      return [made, await echo()];
    },
    async routeChange() {
      await page.route("**/echo", (route) => route.continue({ method: "POST", postData: "changed" }));
      const changed = await echo();
      await page.unrouteAll();
      return changed;
    },
    async routeAbort() {
      await page.route("**/echo", (route) => route.abort());
      const aborted = await echo().catch(() => "aborted");
      await page.unrouteAll();
      return aborted;
    },
    routeSocket: () =>
      apart({}, async (page) => {
        await page.routeWebSocket("**/socket", (socket) =>
          socket.onMessage((message) => socket.send(`faked ${message}`)),
        );
        await page.goto(start);
        return page.evaluate(
          () =>
            new Promise((done) => {
              const socket = new WebSocket(`${location.origin.replace("http", "ws")}/socket`);
              socket.onopen = () => socket.send("x");
              socket.onmessage = ({ data }) => done(data);
            }),
        );
      }),
    async answers() {
      const [answer] = await Promise.all([
        page.waitForResponse("**/echo"),
        page.evaluate(() => void fetch("/echo", { method: "POST", body: "q" })),
      ]);
      return [answer.status(), await answer.text(), answer.request().postData()];
    },
    async sockets() {
      const [socket] = await Promise.all([
        page.waitForEvent("websocket"),
        page.evaluate(() => {
          const socket = new WebSocket(`${location.origin.replace("http", "ws")}/socket`);
          socket.onopen = () => setTimeout(() => socket.send("frame"), 100);
        }),
      ]);
      return (await socket.waitForEvent("framereceived")).payload;
    },
    async idle() {
      await page.goto(start, { waitUntil: "networkidle" });
      return "idle";
    },
    headers: () =>
      apart({ extraHTTPHeaders: { "x-mine": "yes" }, locale: "tr-TR", userAgent: "Mine/1" }, async (page) =>
        (await page.goto(`${start}/headers`))?.json(),
      ),
    signIn: () =>
      apart({ httpCredentials: { username: "me", password: "pass" } }, async (page) =>
        (await page.goto(`${start}/basic`))?.text(),
      ),
    phone: () =>
      apart(
        {
          viewport: { width: 400, height: 700 },
          deviceScaleFactor: 2,
          isMobile: true,
          hasTouch: true,
          colorScheme: "dark",
          timezoneId: "Asia/Tokyo",
          locale: "de-DE",
          geolocation: { latitude: 41, longitude: 29 },
          permissions: ["geolocation"],
        },
        async (page) => {
          await page.goto(start);
          await page.tap("h1");
          return page.evaluate(async () => [
            devicePixelRatio,
            "ontouchstart" in window,
            matchMedia("(prefers-color-scheme: dark)").matches,
            Intl.DateTimeFormat().resolvedOptions().timeZone,
            navigator.language,
            await new Promise((done) =>
              navigator.geolocation.getCurrentPosition(
                ({ coords }) => done(coords.latitude),
                (error) => done(error.message),
              ),
            ),
          ]);
        },
      ),
    offline: () =>
      apart({}, async (page) => {
        await page.goto(start);
        const said = [];
        for (const isOffline of [true, false]) {
          await page.context().setOffline(isOffline);
          said.push(
            await page.evaluate(() =>
              fetch("/echo").then(
                () => "went",
                () => "did not go",
              ),
            ),
          );
        }
        return said;
      }),
    cookies: () =>
      apart({}, async (page) => {
        const context = page.context();
        await context.addCookies([{ name: "mine", value: "v", url: start }]);
        await page.goto(`${start}/headers`);
        const { cookie } = JSON.parse((await page.textContent("body")) ?? "");
        const names = (await context.cookies()).map(({ name }) => name);
        await context.clearCookies();
        return [cookie, names, await context.cookies()];
      }),
    async state() {
      const path = file("state.json");
      await apart({}, async (page) => {
        await page.goto(start);
        await page.evaluate(() => localStorage.setItem("kept", "yes"));
        await page.context().storageState({ path });
      });
      return apart({ storageState: path }, async (page) => {
        await page.goto(start);
        return page.evaluate(() => localStorage.getItem("kept"));
      });
    },
    before: () =>
      apart({}, async (page) => {
        await page.addInitScript(() => Object.assign(window, { early: 1 }));
        await page.exposeFunction("add", (a: number, b: number) => a + b);
        await page.goto(start);
        return page.evaluate("Promise.resolve(add(early, 2))");
      }),
    clock: () =>
      apart({}, async (page) => {
        await page.clock.install({ time: new Date("2030-01-01T00:00:00Z") });
        await page.goto(start);
        await page.clock.fastForward("01:00:00");
        return page.evaluate(() => new Date().toISOString().slice(0, 13));
      }),
    async said() {
      const said: string[] = [];
      page.on("console", (message) => said.push(`${message.type()} ${message.text()}`));
      page.on("pageerror", ({ message }) => said.push(message));
      await page.evaluate(() => {
        console.warn("careful");
        setTimeout(() => {
          throw new Error("boom");
        });
      });
      while (said.length < 2) await page.waitForTimeout(20);
      return said;
    },
    async workers() {
      const [worker] = await Promise.all([
        page.waitForEvent("worker"),
        page.evaluate(() => void Object.assign(window, { kept: new Worker("/worker.js") })),
      ]);
      return worker.evaluate(() => "importScripts" in self);
    },
    serviceWorkers: () =>
      apart({}, async (page) => {
        await page.goto(start);
        const [worker] = await Promise.all([
          page.context().waitForEvent("serviceworker"),
          page.evaluate(() => navigator.serviceWorker.register("/service.js").then(() => {})),
        ]);
        return worker.evaluate(() => "clients" in self);
      }),
    tracing: () =>
      apart({}, async (page) => {
        await page.context().tracing.start({ screenshots: true, snapshots: true });
        await page.goto(start);
        await page.context().tracing.stop({ path: file("trace.zip") });
        return statSync(file("trace.zip")).size > 1_000;
      }),
    async har() {
      await apart({ recordHar: { path: file("a.har") } }, (page) => page.goto(start));
      return JSON.parse(readFileSync(file("a.har"), "utf8")).log.entries.length > 0;
    },
    async coverage() {
      await page.coverage.startJSCoverage();
      await page.goto(start);
      return (await page.coverage.stopJSCoverage()).length;
    },
    aria: () => page.locator("form").ariaSnapshot(),
    async history() {
      await page.goto(`${start}/popup`);
      await page.goBack();
      const title = await page.title();
      await page.goForward();
      return [title, await page.title()];
    },
    async sentAgain() {
      await page.click("form button");
      await page.waitForSelector("#got");
      await page.reload();
      return page.textContent("#got");
    },
    async popupUnasked() {
      const [popup] = await Promise.all([
        page.waitForEvent("popup", { timeout: 3_000 }),
        page.addScriptTag({ content: "setTimeout(() => window.open('/popup'), 100)" }),
      ]);
      await popup.close();
      return "opened";
    },
    /** Chrome's popup blocker allows one window for each click. */
    windows: () => page.evaluate(() => [1, 2, 3].map(() => window.open("/popup") !== null)),
    async entries() {
      await page.evaluate(() => {
        for (let i = 1; i <= 300; i += 1) history.pushState(i, "", `#${i}`);
      });
      return page.evaluate(() => [history.state, location.hash]);
    },
    mouse: () =>
      page.evaluate(() => ["(hover: hover)", "(pointer: fine)"].map((query) => matchMedia(query).matches)),
    width: () => page.evaluate(() => innerWidth - document.documentElement.clientWidth),
    async colour() {
      await page.setContent('<div style="position: fixed; inset: 0; background: rgb(200 30 90)"></div>');
      const picture = await page.screenshot({ clip: { x: 0, y: 0, width: 8, height: 8 } });
      return picture.toString("base64");
    },
    async behind() {
      const front = await page.context().newPage();
      await front.goto(start);
      await front.bringToFront();
      const isQuick = await page.evaluate(async () => {
        const from = performance.now();
        for (let i = 0; i < 20; i += 1) await new Promise((done) => setTimeout(done, 10));
        return [performance.now() - from < 1_500, document.visibilityState, document.hasFocus()];
      });
      await front.close();
      return isQuick;
    },
    async tags() {
      await page.setContent("<h1>set</h1>");
      await page.addScriptTag({ content: "document.querySelector('h1').title = 'by script'" });
      await page.addStyleTag({ content: "h1 { color: red }" });
      return page.locator("h1").evaluate((h1) => [h1.getAttribute("title"), getComputedStyle(h1).color]);
    },
    clipboard: () =>
      apart({ permissions: ["clipboard-read", "clipboard-write"] }, async (page) => {
        await page.goto(start);
        return page.evaluate(async () => {
          await navigator.clipboard.writeText("copied");
          return navigator.clipboard.readText();
        });
      }),
    async cdp() {
      const cdp = await page.context().newCDPSession(page);
      return (await cdp.send("Accessibility.getFullAXTree")).nodes.length;
    },
  };
  const said: Record<string, string> = {};
  for (const [name, what] of Object.entries(cases)) {
    if (page.url() !== `${start}/`) await page.goto(start);
    said[name] = await Promise.race([
      what().then(JSON.stringify, (error) => `failed: ${String(error).split("\n")[0]}`),
      new Promise<string>((done) => setTimeout(done, 20_000, "nothing in 20 s")),
    ]);
  }
  return said;
}
