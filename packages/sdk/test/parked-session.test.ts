import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import type net from "node:net";
import {
  type BelljarBrowser,
  type BrowserSession,
  createBrowser,
  HibernationHandleError,
} from "../src/index.ts";
import { createParkedSession, type ParkedSession, type ParkedSessionOptions } from "../src/parked.ts";

const SECRET_SID = `sid-${randomBytes(12).toString("hex")}`;

interface Dashboard {
  sid: string | null;
  tab: string | null;
  user: string | null;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(condition: () => boolean, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await sleep(25);
  }
}

function page(script: string): string {
  return `<!doctype html><html><head><title>pending</title></head><body><script>${script}</script></body></html>`;
}

describe("ParkedSession", () => {
  let server: http.Server;
  let origin = "";
  let blockedHits = 0;
  const browsers: BelljarBrowser[] = [];

  const newBrowser = () => {
    const browser = createBrowser({ warmPoolSize: 0 });
    browsers.push(browser);
    return browser;
  };

  const loggedIn = async (browser: BelljarBrowser): Promise<BrowserSession> => {
    const session = await browser.open({ principalId: "tenant-parked", allow: [origin] });
    await session.goto(`${origin}/login`);
    await session.goto(`${origin}/dashboard?tab=2#section`);
    return session;
  };

  const park = async (options: Partial<ParkedSessionOptions> = {}) => {
    const browser = newBrowser();
    const parked = createParkedSession(browser, await loggedIn(browser), {
      idleHibernateMs: 250,
      ...options,
    });
    return { browser, parked };
  };

  const waitParked = async (browser: BelljarBrowser, parked: ParkedSession) => {
    await waitFor(() => parked.stats().state === "parked");
    await waitFor(() => browser.liveTrackedPids.length === 0);
  };

  const expectDashboard = async (parked: ParkedSession) => {
    const snap = await parked.snapshot();
    expect(snap.url).toBe(`${origin}/dashboard?tab=2#section`);
    expect(JSON.parse(snap.title)).toEqual({ sid: SECRET_SID, tab: "2", user: "alice" } satisfies Dashboard);
  };

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://fixture");
      const sid = /(?:^|;\s*)sid=([^;]+)/.exec(req.headers.cookie ?? "")?.[1] ?? null;
      if (url.pathname === "/blocked") blockedHits += 1;
      res.setHeader("content-type", "text/html; charset=utf-8");
      if (url.pathname === "/login") {
        res.setHeader("set-cookie", `sid=${SECRET_SID}; HttpOnly; Path=/; SameSite=Lax`);
        res.end(page(`localStorage.setItem("user", "alice");`));
        return;
      }
      res.end(
        page(`document.title = JSON.stringify({
          sid: ${JSON.stringify(sid)},
          tab: ${JSON.stringify(url.searchParams.get("tab"))},
          user: localStorage.getItem("user"),
        });`),
      );
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    origin = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
  });

  afterAll(async () => {
    await Promise.allSettled(browsers.map((b) => b.close()));
    server.close();
    for (const b of browsers) expect(b.liveTrackedPids).toEqual([]);
  });

  test("auto-parks on idle with 0 Chrome processes and wakes transparently", async () => {
    const parks: string[] = [];
    const wakes: number[] = [];
    const { browser, parked } = await park({
      onPark: (handle) => parks.push(handle.kind),
      onWake: (event) => wakes.push(event.wakeCount),
    });
    try {
      expect(parked.stats()).toMatchObject({ state: "awake", parkCount: 0, wakeCount: 0 });
      expect(browser.liveTrackedPids).toHaveLength(1);

      await waitParked(browser, parked);
      expect(parked.stats()).toMatchObject({ state: "parked", parkCount: 1, wakeCount: 0, inFlightOps: 0 });
      expect(parked.stats().lastHandle).toMatchObject({ kind: "state", principalId: "tenant-parked" });
      expect(parks).toEqual(["state"]);

      await expectDashboard(parked);
      expect(parked.stats()).toMatchObject({ state: "awake", parkCount: 1, wakeCount: 1 });
      expect(wakes).toEqual([1]);
      expect(browser.liveTrackedPids).toHaveLength(1);
    } finally {
      await parked.close();
    }
    await waitFor(() => browser.liveTrackedPids.length === 0);
  }, 90_000);

  test("concurrent callers on a parked session share a single resume", async () => {
    const { browser, parked } = await park();
    try {
      await waitParked(browser, parked);
      const [snap, tabs] = await Promise.all([parked.snapshot(), parked.tabs(), parked.wake()]);
      expect(snap.url).toBe(`${origin}/dashboard?tab=2#section`);
      expect(tabs).toHaveLength(1);
      expect(parked.stats()).toMatchObject({ state: "awake", parkCount: 1, wakeCount: 1 });
      expect(browser.liveTrackedPids).toHaveLength(1);
    } finally {
      await parked.close();
    }
  }, 90_000);

  test("in-flight operations hold the session awake; it parks after they finish", async () => {
    const { browser, parked } = await park({ idleHibernateMs: 150 });
    try {
      const slow = parked.withSession(async (session) => {
        await sleep(450);
        return session.tabs();
      });
      await sleep(300);
      expect(parked.stats()).toMatchObject({ state: "awake", parkCount: 0, inFlightOps: 1 });
      await expect(parked.parkNow()).rejects.toThrow("cannot park while operations are in flight");
      expect(await slow).toHaveLength(1);
      expect(parked.stats()).toMatchObject({ state: "awake", parkCount: 0, inFlightOps: 0 });

      await waitParked(browser, parked);
      expect(parked.stats()).toMatchObject({ state: "parked", parkCount: 1 });
    } finally {
      await parked.close();
    }
  }, 90_000);

  test("close() while awake, parked, mid-park, or mid-wake leaves 0 Chrome processes", async () => {
    const browser = newBrowser();
    for (const bad of [99, 150.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => createParkedSession(browser, {} as BrowserSession, { idleHibernateMs: bad })).toThrow(
        RangeError,
      );
    }

    const scenarios: Record<string, (parked: ParkedSession) => Promise<unknown>> = {
      awake: async () => undefined,
      parked: (parked) => parked.parkNow(),
      "mid-park": async (parked) => {
        parked.parkNow().catch(() => undefined);
        expect(parked.stats().state).toBe("parking");
      },
      "mid-wake": async (parked) => {
        await parked.parkNow();
        parked.wake().catch(() => undefined);
        expect(parked.stats().state).toBe("waking");
      },
    };
    for (const [name, setup] of Object.entries(scenarios)) {
      const parked = createParkedSession(browser, await loggedIn(browser), { idleHibernateMs: 60_000 });
      await setup(parked);
      await parked.close();
      expect({ name, state: parked.stats().state }).toEqual({ name, state: "closed" });
      expect(parked.stats().lastHandle).toBeNull();
      await expect(parked.tabs()).rejects.toThrow("parked session is closed");
      await waitFor(() => browser.liveTrackedPids.length === 0);
    }
  }, 120_000);

  test("an expired hibernation handle fails closed without launching Chrome", async () => {
    const { browser, parked } = await park({ hibernationTtlMs: 1, idleHibernateMs: 60_000 });
    try {
      await parked.parkNow();
      await sleep(20);
      const error = await parked.snapshot().then(
        () => null,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(HibernationHandleError);
      if (error instanceof HibernationHandleError) expect(error.code).toBe("handle_expired");
      expect(parked.stats()).toMatchObject({ state: "closed", wakeCount: 0 });
      expect(browser.liveTrackedPids).toEqual([]);
      await expect(parked.tabs()).rejects.toThrow("parked session is closed");
    } finally {
      await parked.close();
    }
  }, 90_000);

  test("hooks on the initial session and use() hooks keep enforcing across every park and wake", async () => {
    const browser = newBrowser();
    const initial = await loggedIn(browser);
    initial.use({
      beforeAction: (ctx) =>
        ctx.step.op === "goto" && ctx.step.url.includes("/forbidden") ? ctx.deny("no forbidden") : undefined,
      onRequest: (ctx) => (new URL(ctx.url).pathname === "/blocked" ? ctx.block("policy") : undefined),
    });
    const parked = createParkedSession(browser, initial, { idleHibernateMs: 60_000 });
    try {
      for (let cycle = 1; cycle <= 2; cycle++) {
        await parked.parkNow();
        expect(parked.stats()).toMatchObject({ state: "parked", parkCount: cycle });
        await waitFor(() => browser.liveTrackedPids.length === 0);
        blockedHits = 0;
        await expect(parked.goto(`${origin}/forbidden`)).rejects.toThrow("no forbidden");
        expect(parked.stats()).toMatchObject({ state: "awake", wakeCount: cycle });
        await parked.goto(`${origin}/blocked`).catch(() => undefined);
        expect(blockedHits).toBe(0);
        await parked.goto(`${origin}/dashboard?tab=2#section`);
        await expectDashboard(parked);
      }

      // Registered while parked: armed before the first op after wake.
      await parked.parkNow();
      const off = parked.use({
        beforeAction: (ctx) =>
          ctx.step.op === "goto" && ctx.step.url.includes("/also-forbidden") ? ctx.deny("also") : undefined,
      });
      await expect(parked.goto(`${origin}/also-forbidden`)).rejects.toThrow("also");
      await parked.parkNow();
      await expect(parked.goto(`${origin}/also-forbidden`)).rejects.toThrow("also");
      off();
      await parked.goto(`${origin}/also-forbidden`);
      await parked.parkNow();
      await parked.goto(`${origin}/also-forbidden`);
      await expect(parked.goto(`${origin}/forbidden`)).rejects.toThrow("no forbidden");
    } finally {
      await parked.close();
    }
    await waitFor(() => browser.liveTrackedPids.length === 0);
  }, 120_000);

  test("throwing onPark/onWake/onParkError callbacks never crash the process or change state", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => void unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      let parkErrors = 0;
      // An invalid hibernation TTL makes every idle park fail while the session stays live.
      const failing = await park({
        idleHibernateMs: 150,
        hibernationTtlMs: 0,
        onParkError: () => {
          parkErrors += 1;
          throw new Error("observer exploded");
        },
      });
      try {
        // A failed idle park re-arms (with backoff) instead of leaving Chrome resident forever.
        await waitFor(() => parkErrors >= 2);
        expect(failing.parked.stats()).toMatchObject({ state: "awake", parkCount: 0 });
        await expectDashboard(failing.parked);
      } finally {
        await failing.parked.close();
      }

      const { parked } = await park({
        idleHibernateMs: 60_000,
        onPark: () => {
          throw new Error("onPark exploded");
        },
        onWake: () => {
          throw new Error("onWake exploded");
        },
      });
      try {
        await expect(parked.parkNow()).resolves.toMatchObject({ kind: "state" });
        expect(parked.stats().state).toBe("parked");
        await expectDashboard(parked);
        expect(parked.stats()).toMatchObject({ state: "awake", wakeCount: 1 });
      } finally {
        await parked.close();
      }
      await sleep(50);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  }, 90_000);

  test("a memory snapshot the provider no longer has closes the session instead of wedging it", async () => {
    const refusal = (reason: string) =>
      Object.assign(new Error(`hibernation refused (${reason})`), { name: "HibernationError", reason });
    const browser = newBrowser();
    let next = refusal("host_capacity_refused");
    let resumes = 0;
    // Only `resume` is replaced: it stands in for a memory-fork provider whose snapshot is gone.
    const provider = Object.create(browser, {
      resume: {
        value: async () => {
          resumes += 1;
          throw next;
        },
      },
    }) as BelljarBrowser;
    const parked = createParkedSession(provider, await loggedIn(browser), { idleHibernateMs: 60_000 });
    try {
      await parked.parkNow();
      await expect(parked.tabs()).rejects.toThrow("host_capacity_refused");
      expect(parked.stats().state).toBe("parked");

      next = refusal("snapshot_not_found");
      await expect(parked.tabs()).rejects.toThrow("snapshot_not_found");
      expect(parked.stats().state).toBe("closed");
      await expect(parked.tabs()).rejects.toThrow("parked session is closed");
      expect(resumes).toBe(2);
      expect(browser.liveTrackedPids).toEqual([]);
    } finally {
      await parked.close();
    }
  }, 90_000);
});
