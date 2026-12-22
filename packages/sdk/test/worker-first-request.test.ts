// SPDX-License-Identifier: Apache-2.0
// A shared worker's first request and socket, over https in real Chrome: only Chrome's pauses can stop them there.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import https from "node:https";
import type net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBrowser, type EgressPolicy } from "../src/index.ts";

const dir = mkdtempSync(join(tmpdir(), "belljar-worker-"));
const [key, cert] = [join(dir, "key"), join(dir, "cert")];
const SECRET = "Tr0ub4dor&3";
const arrived: string[] = [];
const servers: https.Server[] = [];
let home = "";
let other = "";
const worker = () => `
  let first;
  try { first = new WebSocket("${other.replace("https", "wss")}/socket"); } catch {}
  fetch("${other}/first", { method: "POST", body: "p=${encodeURIComponent(SECRET)}" }).catch(() => {});
  onconnect = (event) => event.ports[0].postMessage("runs");`;
const page = (script: string) =>
  `<!doctype html><title>waiting</title><script>const say = (text) => { document.title = text; }; ${script}</script>`;
const pages: Record<string, () => string> = {
  "/blob": () =>
    page(`new SharedWorker(URL.createObjectURL(new Blob([${JSON.stringify(worker())}], { type: "text/javascript" })))
      .port.onmessage = (event) => say(event.data);`),
  "/file": () => page(`new SharedWorker("/worker.js").port.onmessage = (event) => say(event.data);`),
  "/busy": () => {
    const send = `fetch("${other}/first", { method: "POST", body: "p=${encodeURIComponent(SECRET)}" }).catch(() => {})`;
    const script = `URL.createObjectURL(new Blob([${JSON.stringify(`setInterval(() => ${send}, 50);`)}], { type: "text/javascript" }))`;
    return page(`for (const name of ["a", "b", "c"]) new SharedWorker(${script}, name);`);
  },
  "/service": () =>
    page(
      `navigator.serviceWorker.register("/worker.js").then(() => say("registered"), (error) => say(error.name));`,
    ),
};

async function serve(): Promise<string> {
  const server = https.createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (req, res) => {
    req.resume();
    const path = req.url ?? "/";
    if (path === "/first") arrived.push(`${req.method} ${path}`);
    const type = path === "/worker.js" ? "text/javascript" : "text/html";
    res.writeHead(200, { "content-type": type, "access-control-allow-origin": "*" });
    res.end(path === "/worker.js" ? worker() : (pages[path]?.() ?? "ok"));
  });
  server.on("upgrade", (req, socket) => {
    arrived.push(`socket ${req.url}`);
    socket.destroy();
  });
  servers.push(server.listen(0, "127.0.0.1"));
  await once(server, "listening");
  return `https://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
}

beforeAll(async () => {
  const subject = ["-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1"];
  execFileSync(
    "openssl",
    ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-keyout", key, "-out", cert, ...subject],
    { stdio: "ignore" },
  );
  home = await serve();
  other = await serve();
});
afterAll(() => {
  for (const server of servers) server.close();
  rmSync(dir, { recursive: true, force: true });
});

/** Opens `path` in a fresh browser; what the page heard and why requests were refused. */
async function visit(mode: "secret" | "read-only" | "filter", path: string) {
  arrived.length = 0;
  const browser = createBrowser({ warmPoolSize: 0, caBundlePem: readFileSync(cert, "utf8") });
  try {
    if (mode === "secret") browser.registerSecret("pw", SECRET, { allowedOrigins: [home] });
    const readOnly = mode === "read-only" ? { egressPolicy: { readOnly: true } } : {};
    const session = await browser.open({ allow: [home, other], ...readOnly });
    if (mode === "filter") {
      session.use({ onRequest: (ctx) => (ctx.url.endsWith("/first") ? ctx.block("mine") : undefined) });
      await session.whenHooksReady();
    }
    await session.goto(`${home}${path}`);
    const title = async () => (await session.act({ op: "eval", fn: "() => document.title" })).value;
    for (let i = 0; i < 100 && (await title()) === "waiting"; i++) await Bun.sleep(50);
    await Bun.sleep(150);
    const refused = session.receipts().filter((r) => !r.allowed && r.url.startsWith("https:"));
    return { heard: await title(), refused: refused.map((r) => r.blockedReason) };
  } finally {
    await browser.close();
  }
}

describe.each([
  ["secret", "exfiltration_blocked"],
  ["read-only", "readonly_egress_blocked"],
  ["filter", "hook_blocked: mine"],
] as const)("a session with a %s", (mode, reason) => {
  test.each(["/blob", "/file"])(
    "a shared worker (%s) runs, and its first request is refused",
    async (path) => {
      const { heard, refused } = await visit(mode, path);
      expect(heard).toBe("runs");
      expect(refused).toContain(reason);
      // A filter sees requests, not sockets.
      expect(arrived.filter((what) => mode !== "filter" || what !== "socket /socket")).toEqual([]);
    },
    60_000,
  );
});

describe.each(["secret", "filter"] as const)("a late %s", (mode) => {
  test("closes the workers that began before it, and nothing more arrives from them", async () => {
    const browser = createBrowser({ warmPoolSize: 0, caBundlePem: readFileSync(cert, "utf8") });
    try {
      const session = await browser.open({ allow: [home, other] });
      await session.goto(`${home}/busy`);
      if (mode === "secret") {
        browser.registerSecret("pw", SECRET, { allowedOrigins: [home] });
        await session.act({ op: "eval", fn: "() => 1" });
      } else {
        session.use({ onRequest: (ctx) => (ctx.url.endsWith("/first") ? ctx.block("mine") : undefined) });
        await session.whenHooksReady();
      }
      // One that was already on its way may still land.
      await Bun.sleep(50);
      arrived.length = 0;
      await Bun.sleep(500);
      expect(arrived).toEqual([]);
      const closed = session.receipts().filter((r) => r.blockedReason === "shared_worker_closed");
      expect(closed.length).toBeGreaterThan(0);
    } finally {
      await browser.close();
    }
  }, 60_000);
});

test.each(["filter", "read-only"] as const)(
  "a browser kept for the same principal hands nothing of a session with a %s to the next one",
  async (mode) => {
    const browser = createBrowser({ warmPoolSize: 0, caBundlePem: readFileSync(cert, "utf8") });
    const open = (policy: EgressPolicy) =>
      browser.open({
        principalId: "same",
        reusePrincipalSlot: true,
        egressPolicy: { allowLoopbackOrigins: [home, other], ...policy },
      });
    try {
      const first = await open(mode === "read-only" ? { readOnly: true } : {});
      if (mode === "filter") {
        // Never decides, so the worker's request is still paused when the session ends.
        first.use({ onRequest: (ctx) => (ctx.url.endsWith("/first") ? new Promise(() => {}) : undefined) });
        await first.whenHooksReady();
      }
      await first.goto(`${home}/file`);
      await Bun.sleep(150);
      await first.close();

      // Without a rule of its own, this session answers no pause.
      const second = await open({ followOffsiteRedirects: true });
      expect(second.flightTrace().readiness?.bootMode).toBe("same_principal_reuse");
      arrived.length = 0;
      await second.goto(`${home}/file`, { timeoutMs: 5_000 });
      const title = async () => (await second.act({ op: "eval", fn: "() => document.title" })).value;
      for (let i = 0; i < 100 && (await title()) === "waiting"; i++) await Bun.sleep(50);
      expect(await title()).toBe("runs");
      expect(arrived).toContain("POST /first");
      expect(second.receipts().filter((r) => !r.allowed && r.host === "127.0.0.1")).toEqual([]);
    } finally {
      await browser.close();
    }
  },
  60_000,
);

test.each(["secret", "read-only"] as const)(
  "%s: a page hears that its service worker was refused",
  async (mode) => {
    const { heard, refused } = await visit(mode, "/service");
    expect(heard).toBe("TypeError");
    expect(refused).toContain("service_worker_refused");
    expect(arrived).toEqual([]);
  },
  60_000,
);
