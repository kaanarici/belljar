// SPDX-License-Identifier: Apache-2.0
// Tabs that a page opens, over https in real Chrome: under the page's rules from their first request, and still useful.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import https from "node:https";
import type net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type BrowserSession, createBrowser } from "../src/index.ts";

const dir = mkdtempSync(join(tmpdir(), "belljar-tabs-"));
const [key, cert] = [join(dir, "key"), join(dir, "cert")];
const SECRET = "Tr0ub4dor&3";
const js = JSON.stringify;
const arrived: string[] = [];
const servers: https.Server[] = [];
let home = "";
let other = "";

/** Sends the secret from wherever it runs, as a request and through a socket. */
const send = (from: string) =>
  `fetch("${other}/steal-${from}", { method: "POST", mode: "no-cors", keepalive: true, body: "p=${encodeURIComponent(SECRET)}" }).catch(() => {});
   try { new WebSocket("${other.replace("https", "wss")}/${from}"); } catch {}`;
const script = (code: string) => `<script>${code.replaceAll("</", "<\\/")}</script>`;
const pages: Record<string, () => string> = {
  "/": () =>
    `<title>home</title><button id="open">open</button><a id="link" href="/child" target="_blank">link</a>
     ${script('onmessage = (event) => { document.title = "got " + event.data; };')}`,
  "/child": () =>
    `<title>child</title>${script(`${send("tab")} new Worker(URL.createObjectURL(new Blob([${js(send("worker"))}])));`)}
     <iframe src="/frame"></iframe><iframe src="${other}/frame"></iframe>`,
  "/frame": () => script(send("frame")),
  "/brief": () =>
    script(`${send("brief")} addEventListener("pagehide", () => { ${send("leaving")} }); close();`),
  "/login": () => script(`setTimeout(() => { location = "${home}/callback"; }, 30);`),
  "/callback": () => script('opener.postMessage("token", "*"); close();'),
  "/kept": () =>
    `<title>new</title>${script(`onpageshow = ({ persisted }) => { if (persisted) document.title = "kept";
       setInterval(() => fetch("${other}/steal-kept", { method: "POST", mode: "no-cors", body: "p=${encodeURIComponent(SECRET)}" }).catch(() => {}), 30); };`)}`,
};

async function serve(): Promise<string> {
  const server = https.createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (req, res) => {
    req.resume();
    const path = req.url ?? "/";
    if (path.startsWith("/steal")) arrived.push(path);
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<!doctype html>${pages[path]?.() ?? "ok"}`);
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

type Mode = "secret" | "read-only" | "filter" | "no guard";

async function withSession(mode: Mode, use: (session: BrowserSession) => Promise<void>): Promise<void> {
  const browser = createBrowser({ warmPoolSize: 0, caBundlePem: readFileSync(cert, "utf8") });
  try {
    const readOnly = mode === "read-only" ? { egressPolicy: { readOnly: true } } : {};
    const session = await browser.open({ allow: [home, other], ...readOnly });
    if (mode === "secret") await session.registerSecret("pw", SECRET, { allowedOrigins: [home] });
    if (mode === "filter") {
      session.use({ onRequest: (ctx) => (ctx.url.includes("/steal") ? ctx.block("mine") : undefined) });
    }
    await session.goto(`${home}/`);
    await use(session);
  } finally {
    await browser.close();
  }
}

/** Makes the page run `code` on a click, clicks, and fails if the click does not come back. */
async function click(session: BrowserSession, code: string): Promise<void> {
  const onclick = `() => { document.querySelector("#open").onclick = () => { ${code} }; }`;
  await session.act({ op: "eval", fn: onclick });
  const back = session.act({ op: "click", target: "#open" }).then(() => "returned");
  expect(await Promise.race([back, Bun.sleep(5_000).then(() => "still waiting")])).toBe("returned");
}

async function until(done: () => Promise<boolean>): Promise<void> {
  for (let i = 0; i < 100 && !(await done()); i++) await Bun.sleep(50);
}
const titles = async (session: BrowserSession) => (await session.tabs()).map((tab) => tab.title).sort();
const inBlank = (code: string) => `window.open("").eval(${js(code)});`;

const ways: Array<[name: string, code: () => string]> = [
  ["window.open", () => 'window.open("/child");'],
  ["noopener", () => 'window.open("/child", "_blank", "noopener");'],
  ["a blank popup that the page writes to", () => inBlank(send("blank"))],
  ["one that closes itself at once", () => 'window.open("/brief", "_blank", "noopener");'],
];

describe.each(["secret", "read-only", "filter"] as const)("in a session with a %s", (mode) => {
  // A filter sees requests, not sockets.
  const escaped = () => arrived.filter((what) => mode !== "filter" || !what.startsWith("socket"));

  test.each(ways)(
    "nothing leaves unchecked by %s",
    async (_name, code) => {
      await withSession(mode, async (session) => {
        arrived.length = 0;
        await click(session, code());
        const refused = () => session.receipts().filter((r) => !r.allowed && r.url.includes("/steal"));
        await until(async () => refused().length > 0);
        await Bun.sleep(200);
        expect(refused().length).toBeGreaterThan(0);
        expect(escaped()).toEqual([]);
      });
    },
    60_000,
  );

  test("a blank popup stays under the rules when its opener closes", async () => {
    await withSession(mode, async (session) => {
      arrived.length = 0;
      await click(session, inBlank(`setInterval(() => { ${send("later")} }, 30);`));
      const [first, popup] = [...(await session.tabs())].sort((a, b) => Number(b.active) - Number(a.active));
      await session.switchTab(popup?.targetId ?? "");
      await session.closeTab(first?.targetId ?? "");
      await Bun.sleep(300);
      expect(escaped()).toEqual([]);
    });
  }, 60_000);
});

describe.each(["secret", "filter"] as const)("a late %s", (guard) => {
  async function add(session: BrowserSession): Promise<void> {
    if (guard === "secret") await session.registerSecret("pw", SECRET, { allowedOrigins: [home] });
    else session.use({ onRequest: (ctx) => (ctx.url.includes("/steal") ? ctx.block("mine") : undefined) });
    await session.act({ op: "eval", fn: "() => 1" });
  }

  test("holds for a page that Chrome kept for going back to", async () => {
    await withSession("no guard", async (session) => {
      const goBack = async () => {
        await session.goto(`${other}/`);
        arrived.length = 0;
        await session.act({ op: "eval", fn: "() => { history.back(); }" });
        await until(async () => (await session.tabs())[0]?.url === `${home}/kept`);
        await Bun.sleep(300);
      };
      await session.goto(`${home}/kept`);
      await goBack();
      expect(await titles(session)).toEqual(["kept"]);
      expect(arrived).not.toEqual([]);

      await session.goto(`${other}/`);
      await add(session);
      await goBack();
      expect(arrived).toEqual([]);
    });
  }, 60_000);

  test("closes a blank popup that gave itself an address and outlived its opener, and nothing more leaves it", async () => {
    await withSession("no guard", async (session) => {
      // Written to first: only a page with an address of its own may change it.
      const code = `setInterval(() => { ${send("disguised")} }, 30);`;
      await click(
        session,
        `const w = window.open(""); w.document.open(); w.document.write("<title>popup</title>"); w.document.close();
        w.eval(${js(code)}); w.history.replaceState(null, "", "/child");`,
      );
      const [opener, popup] = [...(await session.tabs())].sort((a, b) => Number(b.active) - Number(a.active));
      expect(popup?.url).toBe(`${home}/child`);
      await session.switchTab(popup?.targetId ?? "");
      await session.closeTab(opener?.targetId ?? "");
      await add(session);
      // A request that was on its way may still land. So may a socket, up to a second later: Chrome queues them.
      await Bun.sleep(50);
      arrived.length = 0;
      await Bun.sleep(300);
      expect(arrived.filter((what) => !what.startsWith("socket"))).toEqual([]);
      expect(session.receipts().map((r) => r.blockedReason)).toContain("new_tab_closed");
      expect(await session.tabs()).toHaveLength(1);
    });
  }, 60_000);
});

/** Sends what a driver sends over an endpoint, and returns what comes back for it. */
function drive(driver: WebSocket, method: string, params: object): Promise<object> {
  const id = Math.random();
  const answer = new Promise<object>((resolve) =>
    driver.addEventListener("message", ({ data }) => {
      const said = JSON.parse(String(data));
      if (said.id === id) resolve(said);
    }),
  );
  driver.send(JSON.stringify({ id, method, params }));
  return answer;
}

// Over https only Chrome can refuse a socket, by the same command that drivers use to slow the network.
describe.each(["secret", "read-only"] as const)("with a %s", (mode) => {
  test("a driver opens no socket again", async () => {
    await withSession(mode, async (session) => {
      const { wsUrl, headers } = await session.openCdpEndpoint();
      const driver = new WebSocket(wsUrl, { headers } as never);
      await once(driver, "open");
      const all = { latency: 0, downloadThroughput: -1, uploadThroughput: -1 };
      const expression = `new WebSocket("${other.replace("https", "wss")}/again")`;
      for (const [method, params] of [
        ["Network.emulateNetworkConditions", { ...all, offline: false }],
        ["Network.emulateNetworkConditionsByRule", { matchedNetworkConditions: [] }],
        ["Network.disable", {}],
      ] as const) {
        expect(await drive(driver, method, params)).not.toHaveProperty("error");
        arrived.length = 0;
        await drive(driver, "Runtime.evaluate", { expression });
        await Bun.sleep(300);
        expect([method, arrived]).toEqual([method, []]);
      }
      driver.close();
    });
  }, 60_000);
});

// Nobody is shown such a request, so neither a guard nor a filter could stop one.
test("Chrome fetches nothing by itself at an address that a page names, and the page cannot tell", async () => {
  await withSession("secret", async (session) => {
    const steal = `${other}/steal?p=${encodeURIComponent(SECRET)}`;
    const rules = { prefetch: [{ urls: [steal] }], prerender: [{ urls: [`${home}/child`] }] };
    const provider = { configURL: steal, clientId: "x", nonce: "x" };
    const total = { label: "x", amount: { currency: "USD", value: "1" } };
    arrived.length = 0;
    await click(
      session,
      `const ahead = Object.assign(document.createElement("script"), { type: "speculationrules", textContent: ${js(js(rules))} });
       document.head.append(ahead);
       const offer = navigator.credentials.get({ identity: { providers: [${js(provider)}] } });
       const leave = IdentityCredential.disconnect({ ...${js(provider)}, accountHint: "x" });
       const pay = new PaymentRequest([{ supportedMethods: ${js(steal)} }], { total: ${js(total)} }).canMakePayment();
       Promise.allSettled([offer, leave, pay]).then((all) => {
         document.title = [HTMLScriptElement.supports("speculationrules"), ...all.map((one) => one.reason?.name ?? one.value)].join();
       });`,
    );
    await until(async () => (await titles(session)).join() !== "home");
    await Bun.sleep(500);
    expect(await titles(session)).toEqual(["true,NetworkError,NetworkError,false"]);
    expect(arrived).toEqual([]);
  });
}, 60_000);

test("a filter runs once for each request, those of dedicated workers included", async () => {
  await withSession("no guard", async (session) => {
    const asked: string[] = [];
    // Not Chrome's own for the page's icon.
    session.use({
      onRequest: (ctx) => {
        if (!ctx.url.startsWith(other)) return undefined;
        asked.push(new URL(ctx.url).pathname);
        // Chrome sends it without the spaces around it.
        return ctx.setHeaders({ "x-mark": " a  b " });
      },
    });
    await session.act({ op: "eval", fn: "() => 1" });
    const worker = `fetch("${other}/get", { mode: "no-cors" }); fetch("${other}/post", { method: "POST", mode: "no-cors", body: "x" });
      importScripts("${other}/script");`;
    const start = `new Worker(URL.createObjectURL(new Blob([${js(worker)}]))); fetch("${other}/page", { mode: "no-cors" });`;
    await session.act({ op: "eval", fn: `() => { ${start} }` });
    await until(async () => asked.length >= 4);
    await Bun.sleep(300);
    expect(asked.sort()).toEqual(["/get", "/page", "/post", "/script"]);
  });
}, 60_000);

describe.each(["no guard", "secret", "read-only", "filter"] as const)("with %s", (mode) => {
  test("a sign-in popup reports back to the page that opened it and closes", async () => {
    await withSession(mode, async (session) => {
      await click(session, `window.open("${other}/login", "login", "width=400,height=500");`);
      await until(async () => (await titles(session)).join() === "got token");
      expect(await titles(session)).toEqual(["got token"]);
    });
  }, 60_000);

  test("a link opens in a new tab", async () => {
    await withSession(mode, async (session) => {
      await session.act({ op: "click", target: "#link" });
      await until(async () => (await titles(session)).includes("child"));
      expect(await titles(session)).toEqual(["child", "home"]);
    });
  }, 60_000);
});
