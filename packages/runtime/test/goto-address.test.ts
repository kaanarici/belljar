// SPDX-License-Identifier: Apache-2.0
// `goto` reports the address Chrome announced instead of asking the page. It has to be the one the page would give.
import { expect, test } from "bun:test";
import { LocalLeaseProvider } from "@belljar/engine";
import { RuntimeSession } from "../src/session.ts";

const CASES: Record<string, string> = {
  "/plain?q=a b&ü=1": "/plain?q=a%20b&%C3%BC=1",
  "/plain#part two": "/plain#part%20two",
  "/moved": "/plain?from=moved",
  "/replaces": "/replaced#early",
  "/onload": "/after-load",
  "/hash": "/hash#set",
};
const SCRIPTS: Record<string, string> = {
  "/replaces": `history.replaceState(null, "", "/replaced#early")`,
  "/onload": `onload = () => history.pushState(null, "", "/after-load")`,
  "/hash": `location.hash = "set"`,
};

test("goto says where the page is, also when it was sent on or changed its own address", async () => {
  await using server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch({ url }) {
      const { pathname } = new URL(url);
      if (pathname === "/moved") return Response.redirect("/plain?from=moved");
      const html = `<!doctype html><title>${pathname}</title><iframe src="about:blank#inner"></iframe><script>${SCRIPTS[pathname] ?? ""}</script>`;
      return new Response(html, { headers: { "content-type": "text/html" } });
    },
  });
  const { origin } = server.url;
  await using provider = new LocalLeaseProvider({ warmPoolSize: 0, maxConcurrent: 1 });
  const { ready } = provider.acquire({
    principalId: "address",
    renderProfile: { mode: "headless-new", viewport: { width: 1280, height: 720 } },
    egressPolicy: { allowLoopbackOrigins: [origin] },
    deadlineMs: Date.now() + 60_000,
  });
  const session = new RuntimeSession((await ready).control);
  for (const [path, expected] of Object.entries(CASES)) {
    const { finalUrl } = await session.goto(origin + path);
    expect(finalUrl).toBe(origin + expected);
    expect(finalUrl).toBe((await session.control.location()).url);
  }
  // Chrome's own error page is still told apart from the address asked for.
  const nobody = await session.goto(`${origin.replace(/\d+$/, "9")}/`);
  expect(nobody.receipt.outcome).not.toBe("ok");
}, 60_000);
