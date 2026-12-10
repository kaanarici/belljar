import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { once } from "node:events";
import http from "node:http";
import type net from "node:net";
import type { LeaseProvider } from "@belljar/contracts";
import {
  type BelljarBrowser,
  BelljarError,
  createBrowser,
  createParkedSession,
  LeaseRefusedError,
  SessionClosedError,
} from "../src/index.ts";

const refusingProvider = (): LeaseProvider =>
  ({
    acquire: async () => ({
      ok: false,
      outcome: "capacity_refused",
      requestId: "r1",
      reason: "pool_full",
      retryAfterMs: 750,
    }),
  }) as unknown as LeaseProvider;

describe("typed errors and deny-all warning (no Chrome)", () => {
  test("a refused lease throws LeaseRefusedError with outcome, reason, and retryAfterMs", async () => {
    const browser = createBrowser({ provider: refusingProvider() });
    const error = await browser.open({ allow: ["*"] }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(LeaseRefusedError);
    expect(error).toBeInstanceOf(BelljarError);
    expect(error).toMatchObject({
      code: "lease_refused",
      outcome: "capacity_refused",
      reason: "pool_full",
      retryAfterMs: 750,
      retryable: true,
    });
    await browser.close();
    expect(browser.open({ allow: ["*"] })).rejects.toBeInstanceOf(SessionClosedError);
  });

  test("open() without an allow-list warns once per browser; allow: [] and quietDenyAllWarning stay silent", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const noisy = createBrowser({ provider: refusingProvider() });
      await noisy.open().catch(() => {});
      await noisy.open().catch(() => {});
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).toContain("open() has no allow-list; goto() will be refused");

      const quiet = createBrowser({ provider: refusingProvider() });
      await quiet.open({ allow: [] }).catch(() => {});
      await quiet.open({ quietDenyAllWarning: true }).catch(() => {});
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });
});

const PAGES: Record<string, string> = {
  "/": `<title>Home</title><h1>Home</h1>`,
  "/login": `<title>Sign in</title><form><input type="password" aria-label="Password" /><button type="button">Log in</button></form>`,
  "/dialogs": `<title>Dialogs</title><button onclick="out.textContent = 'confirm:' + confirm('Delete?')">Confirm</button><output id="out"></output>`,
};

describe("SDK session surface (real Chrome)", () => {
  let server: http.Server;
  let origin = "";
  let browser: BelljarBrowser;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const path = new URL(req.url ?? "/", "http://x").pathname;
      res.setHeader("content-type", "text/html; charset=utf-8");
      if (path === "/") res.setHeader("set-cookie", "sid=abc123; HttpOnly; Path=/");
      res.end(`<!doctype html><html><body>${PAGES[path] ?? PAGES["/"]}</body></html>`);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    origin = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
    browser = createBrowser({ warmPoolSize: 0, maxConcurrent: 3 });
  });

  afterAll(async () => {
    await browser.close();
    await new Promise((r) => server.close(r));
  });

  test("onGate end() closes the session; later calls throw SessionClosedError(gate_ended)", async () => {
    const session = await browser.open({ allow: [origin] });
    session.use({ onGate: (ctx) => ctx.end() });
    await session.goto(`${origin}/login`);
    const error = await session.goto(`${origin}/`).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SessionClosedError);
    expect((error as SessionClosedError).reason).toBe("gate_ended");
    await expect(session.snapshot()).rejects.toBeInstanceOf(SessionClosedError);
    await expect(session.act({ op: "eval", fn: "() => 1" })).rejects.toBeInstanceOf(SessionClosedError);
  });

  test("attach({ compatibility }) returns wsEndpoint + bearer headers; playwright mode allows Runtime.enable", async () => {
    await using session = await browser.open({ allow: [origin] });
    await session.goto(`${origin}/`);
    expect(session.attach({ mode: "shared", compatibility: "playwright" })).rejects.toBeInstanceOf(TypeError);

    const send = async (
      c: { wsEndpoint: string; headers: Readonly<Record<string, string>> },
      method: string,
    ): Promise<{ result?: unknown; error?: { message: string } }> => {
      const ws = new WebSocket(c.wsEndpoint, { headers: { ...c.headers } } as unknown as string[]);
      await once(ws as unknown as EventTarget, "open");
      try {
        const reply = new Promise<{ result?: unknown; error?: { message: string } }>((resolve) => {
          ws.addEventListener("message", (ev) => {
            const msg = JSON.parse(String(ev.data));
            if (msg.id === 1) resolve(msg);
          });
        });
        ws.send(JSON.stringify({ id: 1, method, params: {} }));
        return await reply;
      } finally {
        ws.close();
      }
    };

    const quiet = await session.attach();
    expect(quiet.compatibility).toBe("quiet");
    expect(quiet.wsEndpoint).toBe(quiet.wsUrl);
    expect(quiet.headers).toEqual({ Authorization: `Bearer ${quiet.token}` });
    expect((await send(quiet, "Runtime.enable")).error).toBeDefined();
    await quiet.release();

    const pw = await session.attach({ compatibility: "playwright" });
    expect(pw.compatibility).toBe("playwright");
    expect((await send(pw, "Runtime.enable")).error).toBeUndefined();
    await pw.release();

    const endpoint = await session.openCdpEndpoint({ compatibility: "playwright" });
    expect(endpoint.tokenHash).toBeString();
    expect(endpoint.activeConnections).toBe(0);
    await endpoint.close();
  });

  test("dialogs(), setDialogPolicy(), and cookieHeader() are exposed on the session", async () => {
    await using session = await browser.open({ allow: [origin] });
    await session.goto(`${origin}/`);
    expect(await session.cookieHeader(`${origin}/`)).toBe("sid=abc123");

    await session.goto(`${origin}/dialogs`);
    session.setDialogPolicy("accept");
    const button = (await session.snapshot()).find({ role: "button", name: "Confirm" });
    await session.act({ op: "click", target: button?.ref ?? "" });
    expect(session.dialogs().map((d) => `${d.type}:${d.handledAction}`)).toEqual(["confirm:accepted"]);
  });

  test("ParkedSession forwards new primitives, re-applies dialog policy on wake, and pins while attached", async () => {
    const parked = createParkedSession(browser, await browser.open({ allow: [origin] }), {
      idleHibernateMs: 150,
    });
    try {
      await parked.goto(`${origin}/dialogs`);
      parked.setDialogPolicy("accept");
      await parked.parkNow();
      const button = (await parked.snapshot()).find({ role: "button", name: "Confirm" });
      await parked.act({ op: "click", target: button?.ref ?? "" });
      expect((await parked.dialogs()).map((d) => d.handledAction)).toEqual(["accepted"]);
      expect((await parked.exportApiSpec()).endpoints).toBeArray();
      expect((await parked.script("return 2 + 3")).ok).toBe(true);

      const controller = await parked.attach();
      await new Promise((r) => setTimeout(r, 400));
      expect(parked.state).toBe("awake");
      await controller.release();
      expect(parked.stats().inFlightOps).toBe(0);
    } finally {
      await parked.close();
    }
    await expect(parked.tabs()).rejects.toBeInstanceOf(SessionClosedError);
  });
});
