import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { once } from "node:events";
import http from "node:http";
import type net from "node:net";
import type { GateHookContext, GateHookDecision } from "@belljar/contracts";
import { isProcessAlive } from "@belljar/contracts";
import { QuietBrowserControl } from "@belljar/engine";
import { HookBus } from "../src/hooks.ts";
import { ActionRefusalError, type BelljarBrowser, type BrowserSession, createBrowser } from "../src/index.ts";

const HOME = `<!doctype html><html><head><title>Hooks Fixture</title></head><body>
  <button id="save" type="button" onclick="document.querySelector('#out').textContent='saved'">Save</button>
  <div id="out">idle</div></body></html>`;
const LOGIN = `<!doctype html><html><head><title>Sign in</title></head><body>
  <form><input type="password" aria-label="Password" /><button type="button">Log in</button></form></body></html>`;
const WELCOME = `<!doctype html><html><head><title>Welcome</title></head><body><h1>Welcome home</h1></body></html>`;

async function listen(handler: http.RequestListener): Promise<{ server: http.Server; origin: string }> {
  const server = http.createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { server, origin: `http://127.0.0.1:${(server.address() as net.AddressInfo).port}` };
}

/** One raw CDP call over a Belljar bridge endpoint. */
async function cdp(wsUrl: string, token: string, method: string, params: object = {}): Promise<unknown> {
  const ws = new WebSocket(`${wsUrl}?token=${encodeURIComponent(token)}`);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", () => reject(new Error("ws upgrade rejected")), { once: true });
  });
  try {
    return await new Promise((resolve, reject) => {
      ws.addEventListener("message", (ev) => {
        const msg = JSON.parse(String(ev.data)) as {
          id?: number;
          result?: unknown;
          error?: { message: string };
        };
        if (msg.id !== 1) return;
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      });
      ws.send(JSON.stringify({ id: 1, method, params }));
    });
  } finally {
    ws.close();
  }
}

describe("onGate deadline", () => {
  const gate = (bus: HookBus) =>
    bus.onGate(
      { detection: { needed: true } } as unknown as Omit<GateHookContext, "signal" | "continue" | "end">,
      [],
    );
  const slowEnd = (ms: number) => ({
    onGate: (ctx: GateHookContext) =>
      new Promise<GateHookDecision>((r) => setTimeout(() => r(ctx.end()), ms)),
  });

  test("onGate gets its own budget beyond the 30s validating-hook cap", async () => {
    const bus = new HookBus();
    bus.use(slowEnd(60), { timeoutMs: 10 });
    expect(await gate(bus)).toBe(true);
    const tight = new HookBus();
    tight.use(slowEnd(60), { gateTimeoutMs: 10 });
    expect(await gate(tight)).toBe(false);
  });
});

describe("session.use() hooks + session.attach() baton (real Chrome)", () => {
  let fixture: { server: http.Server; origin: string };
  let forbidden: { server: http.Server; origin: string };
  let forbiddenHits = 0;
  let browser: BelljarBrowser;
  const echoed: Array<Record<string, string | string[] | undefined>> = [];

  beforeAll(async () => {
    forbidden = await listen((_req, res) => {
      forbiddenHits += 1;
      res.end("reached");
    });
    fixture = await listen((req, res) => {
      const html = (body: string) => {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(body);
      };
      if (req.url === "/login") return html(LOGIN);
      if (req.url === "/welcome") return html(WELCOME);
      if (req.url === "/api/echo") {
        echoed.push(req.headers);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ hook: req.headers["x-belljar-hook"] ?? null, host: req.headers.host }));
        return;
      }
      if (req.url === "/api/right") {
        res.writeHead(201, { "content-type": "application/json" });
        res.end("{}");
        return;
      }
      if (req.url === "/expect") {
        return html(`<!doctype html><html><head><title>Expect</title></head><body>
          <button id="wrong" onclick="fetch('/api/echo', { method: 'POST' })">Wrong</button>
          <button id="right" onclick="fetch('/api/right', { method: 'POST' })">Right</button></body></html>`);
      }
      if (req.url === "/empty") {
        return html(`<!doctype html><html><head><title>Empty</title></head><body><div id="out">pending</div>
          <script>fetch("/api/none").then((r) => r.text().then((t) => {
            document.querySelector("#out").textContent = "status:" + r.status + ":" + t.length;
          }));</script></body></html>`);
      }
      if (req.url === "/pixel.png" || req.url === "/api/mock" || req.url === "/api/none") {
        res.writeHead(500);
        res.end("origin server should not be asked");
        return;
      }
      if (req.url === "/net") {
        return html(`<!doctype html><html><head><title>Net</title></head><body><div id="out">pending</div>
          <script>
            const reach = (u) => fetch(u, { mode: "no-cors" }).then(() => "reached", () => "failed");
            Promise.all([
              fetch("/api/mock").then((r) => r.json()),
              fetch("/api/echo").then((r) => r.json()),
              fetch("/pixel.png").then((r) => r.status, () => "failed"),
              reach(${JSON.stringify(`${forbidden.origin}/steal`)}),
              reach("http://169.254.169.254/latest/meta-data/"),
            ]).then(([mock, echo, pixel, other, metadata]) => {
              document.querySelector("#out").textContent = JSON.stringify({ mock, echo, pixel, other, metadata });
            });
          </script></body></html>`);
      }
      return html(HOME);
    });
    browser = createBrowser({ warmPoolSize: 0, maxConcurrent: 4 });
  });

  afterAll(async () => {
    await browser.close();
    await Promise.all([fixture, forbidden].map(({ server }) => new Promise((r) => server.close(r))));
  });

  const open = async (): Promise<BrowserSession> => {
    const session = await browser.open({ allow: [fixture.origin] });
    await session.goto(`${fixture.origin}/`);
    return session;
  };

  test("beforeAction denies eval, replaces a target, and audits decisions on the receipt", async () => {
    await using session = await open();
    const save = (await session.snapshot()).find({ role: "button", name: "Save" });
    expect(save).toBeDefined();
    const off = session.use({
      beforeAction: (ctx) => {
        if (ctx.step.op === "eval") return ctx.deny("no eval in prod");
        if (ctx.step.op === "click" && ctx.step.target === "#decoy" && save) {
          return ctx.replace({ ...ctx.step, target: save.ref });
        }
      },
    });

    const denied = await session.act({ op: "eval", fn: "() => 1" }, { throwOnRefusal: false });
    expect(denied.ok).toBe(false);
    expect(denied.evidence.reason).toBe("hook_denied");
    expect(denied.error).toBe("no eval in prod");
    expect(denied.hooks).toEqual([
      {
        hook: "beforeAction",
        index: 0,
        decision: "deny",
        reason: "no eval in prod",
        durationMs: expect.any(Number),
      },
    ]);
    await expect(session.act({ op: "eval", fn: "() => 1" })).rejects.toBeInstanceOf(ActionRefusalError);
    const batch = await session.run(
      [
        { op: "extract", selector: "#out" },
        { op: "eval", fn: "() => 2" },
      ],
      { throwOnRefusal: false },
    );
    expect(batch.evidence?.reason).toBe("hook_denied");
    expect(batch.steps).toHaveLength(0);

    const replaced = await session.act({ op: "click", target: "#decoy" });
    expect(replaced.ok).toBe(true);
    expect(replaced.target).toBe(save?.ref);
    expect(replaced.hooks?.map((h) => h.decision)).toEqual(["replace"]);
    expect((await session.act({ op: "extract", selector: "#out" })).value).toBe("saved");

    off();
    const allowed = await session.act({ op: "eval", fn: "() => 40 + 2" });
    expect(allowed.value).toBe(42);
    expect(allowed.hooks).toBeUndefined();
  });

  test("onRefusal is lazy and retryAt(realRef) recovers a broken target", async () => {
    await using session = await open();
    const counts = { snapshot: 0, screenshot: 0 };
    const realSnapshot = session.snapshot.bind(session);
    const realScreenshot = session.screenshot.bind(session);
    session.snapshot = (o) => {
      counts.snapshot += 1;
      return realSnapshot(o);
    };
    session.screenshot = () => {
      counts.screenshot += 1;
      return realScreenshot();
    };
    const reasons: string[] = [];
    session.use({
      onRefusal: async (ctx) => {
        reasons.push(ctx.reason);
        const ref = (await ctx.snapshot()).find({ role: "button", name: "Save" })?.ref;
        return ref ? ctx.retryAt(ref) : ctx.giveUp();
      },
    });

    const receipt = await session.act({ op: "click", target: "#missing", timeoutMs: 300 });
    expect(reasons).toEqual(["target_not_found"]);
    expect(receipt.ok).toBe(true);
    expect(receipt.hooks?.map((h) => `${h.hook}:${h.decision}`)).toEqual(["onRefusal:retryAt"]);
    expect(counts).toEqual({ snapshot: 1, screenshot: 0 });

    const fine = await session.act({ op: "extract", selector: "#out" });
    expect(fine.value).toBe("saved");
    expect(counts).toEqual({ snapshot: 1, screenshot: 0 });
  });

  test("onGate fires on a login gate with live view + CDP, and detection never runs unhooked", async () => {
    await using session = await open();
    let probes = 0;
    const realDetect = session.detectHandoff.bind(session);
    session.detectHandoff = () => {
      probes += 1;
      return realDetect();
    };

    await session.goto(`${fixture.origin}/login`);
    await session.act({ op: "extract", selector: "title" });
    expect(probes).toBe(0);

    const gates: string[] = [];
    session.use(
      {
        onGate: async (ctx) => {
          gates.push(`${ctx.detection.kind}:${ctx.title}`);
          expect((await ctx.snapshot()).find({ role: "textbox", name: "Password" })).toBeDefined();
          const live = await ctx.openLiveView();
          expect(live.url).toContain("#token=");
          await live.close();
          const endpoint = await ctx.openCdpEndpoint();
          await cdp(endpoint.wsUrl, endpoint.token, "Page.navigate", { url: `${fixture.origin}/welcome` });
          await endpoint.close();
          return ctx.continue();
        },
      },
      { timeoutMs: 15_000 },
    );

    await session.goto(`${fixture.origin}/login`);
    expect(gates).toEqual(["auth_required:Sign in"]);
    expect(probes).toBe(1);
    const after = await session.act({ op: "waitFor", text: "Welcome home", timeoutMs: 5_000 });
    expect(after.ok).toBe(true);
    expect(after.handoff).toBeUndefined();
    expect(gates).toHaveLength(1);
  });

  test("onRequest blocks, fulfills, and re-headers allowed traffic but can never widen egress", async () => {
    await using session = await open();
    const seen: string[] = [];
    session.use({
      onRequest: (ctx) => {
        seen.push(ctx.url);
        const path = new URL(ctx.url).pathname;
        if (path === "/pixel.png") return ctx.block("no pixels");
        if (path === "/api/mock") {
          return ctx.fulfill({
            status: 200,
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ mocked: true }),
          });
        }
        if (path === "/api/echo") return ctx.setHeaders({ "x-belljar-hook": "yes", host: "evil.test" });
        if (!ctx.url.startsWith(fixture.origin)) return ctx.fulfill({ status: 200, body: "widened" });
      },
    });

    await session.goto(`${fixture.origin}/net`);
    const done = await session.act({ op: "waitFor", text: "metadata", timeoutMs: 10_000 });
    expect(done.ok).toBe(true);
    const out = JSON.parse(String((await session.act({ op: "extract", selector: "#out" })).value));
    expect(out).toEqual({
      mock: { mocked: true },
      echo: { hook: "yes", host: new URL(fixture.origin).host },
      pixel: "failed",
      other: "failed",
      metadata: "failed",
    });
    expect(seen.every((u) => u.startsWith(fixture.origin))).toBe(true);
    expect(seen.some((u) => u.endsWith("/api/echo"))).toBe(true);
    expect(forbiddenHits).toBe(0);
    expect(echoed.at(-1)?.["x-belljar-hook"]).toBe("yes");

    const blocked = session.receipts().filter((r) => !r.allowed);
    expect(
      blocked.some((r) => r.url.endsWith("/pixel.png") && r.blockedReason === "hook_blocked: no pixels"),
    ).toBe(true);
    expect(blocked.some((r) => r.url.startsWith(forbidden.origin))).toBe(true);
  });

  test("onRefusal recovers expect_unmet by retrying at another target", async () => {
    await using session = await open();
    await session.goto(`${fixture.origin}/expect`);
    const reasons: string[] = [];
    session.use({
      onRefusal: (ctx) => {
        reasons.push(ctx.reason);
        return ctx.retryAt("#right");
      },
    });
    const receipt = await session.act(
      { op: "click", target: "#wrong", expect: { request: { method: "POST", path: "/api/right" } } },
      { settleMaxMs: 600 },
    );
    expect(reasons).toEqual(["expect_unmet"]);
    expect(receipt.ok).toBe(true);
    expect(receipt.effect).toBe("confirmed");
    expect(receipt.evidence.requestMatched).toMatchObject({ method: "POST", status: 201 });
    expect(receipt.hooks?.map((h) => `${h.hook}:${h.decision}`)).toEqual(["onRefusal:retryAt"]);

    const all = session.listNetworkRequests({ limit: 500 });
    expect(all.length).toBeGreaterThan(1);
    expect(session.listNetworkRequests({ limit: 1 })).toEqual(all.slice(-1));
  });

  test("onRequest fulfill({ status: 204 }) without a body serves an empty response", async () => {
    await using session = await open();
    session.use({
      onRequest: (ctx) => (ctx.url.endsWith("/api/none") ? ctx.fulfill({ status: 204 }) : undefined),
    });
    await session.goto(`${fixture.origin}/empty`);
    const done = await session.act({ op: "waitFor", text: "status:", timeoutMs: 5_000 });
    expect(done.ok).toBe(true);
    expect((await session.act({ op: "extract", selector: "#out" })).value).toBe("status:204:0");
  });

  test("a failed onRequest install never leaks a rejection, fails ops closed, and retries", async () => {
    await using session = await open();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => void unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    const fail = () => Promise.reject(new Error("fetch_enable_failed"));
    const spy = spyOn(QuietBrowserControl.prototype, "setRequestHook")
      .mockImplementationOnce(fail)
      .mockImplementationOnce(fail);
    try {
      const seen: string[] = [];
      session.use({ onRequest: (ctx) => void seen.push(ctx.url) });
      await new Promise((r) => setTimeout(r, 50));
      expect(unhandled).toEqual([]);
      await expect(session.act({ op: "eval", fn: "() => 1" })).rejects.toThrow("fetch_enable_failed");
      const ok = await session.act({ op: "eval", fn: "() => 2" });
      expect(ok.value).toBe(2);
      expect(spy).toHaveBeenCalledTimes(3);
      await session.goto(`${fixture.origin}/welcome`);
      expect(seen.some((u) => u.endsWith("/welcome"))).toBe(true);
    } finally {
      spy.mockRestore();
      process.off("unhandledRejection", onUnhandled);
    }
  });

  test("slow beforeAction fails closed on timeout; close() aborts pending hooks with zero leaked PIDs", async () => {
    const session = await open();
    const offSlow = session.use({ beforeAction: () => new Promise(() => {}) }, { timeoutMs: 100 });
    const timedOut = await session.act({ op: "eval", fn: "() => 1" }, { throwOnRefusal: false });
    expect(timedOut.evidence.reason).toBe("hook_denied");
    expect(timedOut.error).toBe("hook_timeout");
    expect(timedOut.hooks?.[0]?.decision).toBe("timeout");
    offSlow();

    let aborted = false;
    session.use(
      {
        beforeAction: (ctx) =>
          new Promise((resolve) => {
            ctx.signal.addEventListener("abort", () => {
              aborted = true;
              resolve(ctx.allow());
            });
          }),
      },
      { timeoutMs: 30_000 },
    );
    const pending = session.act({ op: "eval", fn: "() => 1" }, { throwOnRefusal: false });
    await new Promise((r) => setTimeout(r, 50));
    const startedAt = Date.now();
    const retired = await session.close();
    const cancelled = await pending;
    expect(Date.now() - startedAt).toBeLessThan(5_000);
    expect(aborted).toBe(true);
    expect(cancelled.evidence.reason).toBe("hook_denied");
    expect(cancelled.error).toBe("session_closed");
    expect(cancelled.hooks?.[0]?.decision).toBe("aborted");
    expect(retired.reapedPid).toBeDefined();
    await new Promise((r) => setTimeout(r, 100));
    if (retired.reapedPid) expect(isProcessAlive(retired.reapedPid)).toBe(false);
  });

  test("exclusive attach() holds the baton: act/run refuse controller_busy until release()", async () => {
    await using session = await open();
    const controller = await session.attach({ mode: "exclusive" });
    expect(controller.role).toBe("owner");

    const look = { op: "eval", fn: "() => 1" } as const;
    const busy = {
      reason: "controller_busy",
      message: expect.stringContaining("its release() gives control back"),
    };
    await expect(session.act(look)).rejects.toMatchObject(busy);
    await expect(session.run([look])).rejects.toMatchObject(busy);
    await expect(session.goto(`${fixture.origin}/`)).rejects.toBeInstanceOf(ActionRefusalError);
    await expect(session.attach()).rejects.toBeInstanceOf(ActionRefusalError);

    const title = (await cdp(controller.wsUrl, controller.token, "Runtime.evaluate", {
      expression: "document.title",
      returnByValue: true,
    })) as { result?: { value?: string } };
    expect(title.result?.value).toBe("Hooks Fixture");

    await controller.release();
    expect(controller.released).toBe(true);
    await expect(
      cdp(controller.wsUrl, controller.token, "Runtime.evaluate", { expression: "1" }),
    ).rejects.toThrow();
    // It ran a script there, which may have changed anything.
    await expect(session.act({ op: "eval", fn: "() => 7" })).rejects.toThrow("{ reviewed: true }");
    await session.handoff().resume(undefined, { reviewed: true });
    const resumed = await session.act({ op: "eval", fn: "() => 7" });
    expect(resumed.ok).toBe(true);
    expect(resumed.value).toBe(7);
  });
});
