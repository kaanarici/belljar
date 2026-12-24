// SPDX-License-Identifier: Apache-2.0
// The room's browser for scripts in it: `import { page } from "belljar"`. Playwright, as it was left by the last one.
import http from "node:http";
import { chromium } from "playwright-core";

/** Connects, and lets a script end when it has nothing more to do, like one without a browser. For that it needs the
 * socket below Playwright, which has no name for it: it is that of the one request for this address. */
async function connect(address) {
  const { request } = http;
  const { pathname } = new URL(address);
  let socket;
  http.request = (...args) => {
    const made = request(...args);
    return made.path === pathname ? made.once("upgrade", (_, upgraded) => (socket = upgraded)) : made;
  };
  const browser = await chromium.connectOverCDP(address).finally(() => (http.request = request));
  const { _connection: connection } = browser;
  if (!socket?.unref || !connection?.sendMessageToServer) return browser;
  // Only while Playwright is at something does its line keep the script going.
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

/** When a page last went somewhere. One that does not answer, perhaps for an open dialog, comes last. */
const since = (one) =>
  Promise.race([
    one.evaluate(() => performance.timeOrigin).catch(() => 0),
    new Promise((done) => setTimeout(done, 500, 0)),
  ]);

export const browser = await connect(process.env.BROWSER);
export const context = browser.contexts()[0];
const pages = context.pages();
const times = pages.length > 1 ? await Promise.all(pages.map(since)) : [0];
/** With several open, the one that went somewhere last. The others are in context.pages(), in no order. */
export const page = pages[times.indexOf(Math.max(...times))] ?? (await context.newPage());

// Playwright times how long a page is quiet, for those who wait for it. A script that does not ends without it.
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
