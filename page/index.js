// SPDX-License-Identifier: Apache-2.0
// The room's browser for scripts in the room: `import { page } from "belljar"`. It is as the last script left it.
import http from "node:http";
import { chromium } from "playwright-core";

/** Connects, and lets a script exit when it has nothing more to do, as it would without a browser. That takes the
 * socket below Playwright, which Playwright does not expose. It belongs to the only HTTP request for this address. */
async function connect(address) {
  const { request } = http;
  const { pathname } = new URL(address);
  let socket;
  http.request = (...args) => {
    const made = request(...args);
    return made.path === pathname ? made.once("upgrade", (_, upgraded) => (socket = upgraded)) : made;
  };
  // While a person has the browser this waits for them, however long they take.
  const browser = await chromium
    .connectOverCDP(address, { timeout: 0 })
    .finally(() => (http.request = request));
  const { _connection: connection } = browser;
  if (!socket?.unref || !connection?.sendMessageToServer) return browser;
  // The connection keeps the script running only while Playwright is waiting for a response.
  const send = connection.sendMessageToServer.bind(connection);
  let busy = 0;
  connection.sendMessageToServer = async (...args) => {
    busy += 1;
    socket.ref();
    try {
      return await send(...args);
    } finally {
      busy -= 1;
      if (!busy) socket.unref();
    }
  };
  socket.unref();
  return browser;
}

/** When a page last navigated. A page that does not respond, perhaps because of an open dialog, comes last. */
const since = (one) =>
  Promise.race([
    one.evaluate(() => performance.timeOrigin).catch(() => 0),
    new Promise((done) => setTimeout(done, 500, 0)),
  ]);

export const browser = await connect(process.env.BROWSER);
export const context = browser.contexts()[0];
// Playwright waits 30 seconds for an element that is not there. An agent can look at the page and correct itself sooner.
context.setDefaultTimeout(10_000);
context.setDefaultNavigationTimeout(30_000);
const pages = context.pages();
const times = pages.length > 1 ? await Promise.all(pages.map(since)) : [0];
/** If several pages are open, the one that navigated last. The others are in context.pages(), in no set order. */
export const page = pages[times.indexOf(Math.max(...times))] ?? (await context.newPage());

// Playwright uses timers to detect when the network is idle. They must not keep a script running that has finished.
const real = (frame) => browser._connection?.toImpl?.(frame);
for (const one of context.pages())
  for (const frame of one.frames()) real(frame)?._networkIdleTimer?.unref?.();
const frames = Object.getPrototypeOf(real(page.mainFrame()) ?? {});
const start = frames._startNetworkIdleTimer;
if (start)
  frames._startNetworkIdleTimer = function () {
    start.call(this);
    this._networkIdleTimer?.unref?.();
  };
