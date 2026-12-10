import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import type net from "node:net";
import { branchSession, raceSession, SPECULATIVE_MUTATION_BLOCKED } from "../src/branch.ts";
import { type BelljarBrowser, type BrowserSession, createBrowser } from "../src/index.ts";

const SECRET_SID = `sid-${randomBytes(12).toString("hex")}`;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function page(title: string, script = ""): string {
  return `<!doctype html><html><head><title>${title}</title></head><body><div id="out"></div><script>${script}</script></body></html>`;
}

async function titleOf(session: BrowserSession, url: string): Promise<string> {
  await session.goto(url);
  return (await session.snapshot()).title;
}

async function settle(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => null,
    (error: unknown) => error,
  );
}

describe("branchSession / raceSession (real Chrome)", () => {
  let server: http.Server;
  let origin: string;
  let crossSiteOrigin: string;
  let serverPostCount = 0;
  /** `${method} ${path}` and `UPGRADE ${path}` hit counts, for writes a guard must stop before the server. */
  const hits = new Map<string, number>();
  const hitCount = (key: string) => hits.get(key) ?? 0;
  const writeHits = () =>
    [...hits].filter(([key]) => !/^(?:GET|HEAD|OPTIONS) /.test(key)).reduce((sum, [, n]) => sum + n, 0);
  const pendingSlow = new Set<http.ServerResponse>();
  const browsers: BelljarBrowser[] = [];

  const login = async (principalId: string): Promise<{ browser: BelljarBrowser; parent: BrowserSession }> => {
    const browser = createBrowser({ warmPoolSize: 0 });
    browsers.push(browser);
    const parent = await browser.open({ principalId, allow: [origin, crossSiteOrigin] });
    await parent.goto(`${origin}/login`);
    return { browser, parent };
  };

  const expectOnlyParentAlive = async (browser: BelljarBrowser, parent: BrowserSession) => {
    await sleep(100);
    expect(browser.liveTrackedPids).toHaveLength(1);
    expect(await titleOf(parent, `${origin}/whoami`)).toBe(`sid:${SECRET_SID}`);
    await parent.close();
    await sleep(100);
    expect(browser.liveTrackedPids).toEqual([]);
  };

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://fixture");
      const sid = /(?:^|;\s*)sid=([^;]+)/.exec(req.headers.cookie ?? "")?.[1] ?? "none";
      const key = `${req.method ?? "GET"} ${url.pathname}`;
      hits.set(key, hitCount(key) + 1);
      res.setHeader("content-type", "text/html; charset=utf-8");
      switch (url.pathname) {
        case "/onload-post":
          res.end(
            page(
              "onload",
              `fetch("/onload-hit", { method: "POST", body: "x" }).then(
                (r) => { document.getElementById("out").textContent = "onload:" + r.status; },
                () => { document.getElementById("out").textContent = "onload:failed"; },
              );`,
            ),
          );
          return;
        case "/side-channels":
          res.end(
            page(
              "side-channels",
              `const parts = {};
              const done = (name, value) => {
                parts[name] = value;
                if (Object.keys(parts).length === 3) {
                  document.getElementById("out").textContent = "done " + JSON.stringify(parts);
                }
              };
              try {
                const ws = new WebSocket("ws://" + location.host + "/ws");
                ws.onopen = () => done("ws", "open");
                ws.onerror = () => done("ws", "error");
              } catch {
                done("ws", "threw");
              }
              done("beacon", String(navigator.sendBeacon("/beacon", "x")));
              const worker = new Worker("/worker.js");
              worker.onmessage = (e) => done("worker", e.data);
              worker.onerror = () => done("worker", "error");
              const frame = document.createElement("iframe");
              frame.src = ${JSON.stringify(`${crossSiteOrigin}/frame-post`)};
              document.body.append(frame);`,
            ),
          );
          return;
        case "/worker.js":
          res.setHeader("content-type", "text/javascript");
          res.end(
            `fetch("/worker-post", { method: "POST", body: "x" }).then((r) => postMessage("worker:" + r.status), () => postMessage("worker:failed"));`,
          );
          return;
        case "/onload-hit":
        case "/beacon":
        case "/worker-post":
        case "/frame-hit":
          res.end("ok");
          return;
        case "/frame-post":
          res.end(page("frame", `fetch("/frame-hit", { method: "POST", body: "x" }).catch(() => {});`));
          return;
        case "/login":
          res.setHeader("set-cookie", `sid=${SECRET_SID}; HttpOnly; Path=/; SameSite=Lax`);
          res.end(page("logged-in"));
          return;
        case "/whoami":
          res.end(page(`sid:${sid}`));
          return;
        case "/fast":
          res.end(page(`fast:${sid}`));
          return;
        case "/slow": {
          pendingSlow.add(res);
          const timer = setTimeout(() => {
            pendingSlow.delete(res);
            res.end(page(`slow:${sid}`));
          }, 4_000);
          res.on("close", () => {
            clearTimeout(timer);
            pendingSlow.delete(res);
          });
          return;
        }
        case "/data":
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ sid }));
          return;
        case "/post-action":
          if (req.method === "POST") serverPostCount += 1;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ posted: req.method === "POST" }));
          return;
        case "/mutate":
          res.end(
            page(
              "mutate",
              `const out = (s) => (r) => r.ok ? r.text().then((t) => s + ":" + t) : s + ":" + r.status;
              Promise.all([
                fetch("/data").then(out("get"), () => "get:failed"),
                fetch("/post-action", { method: "POST" }).then(out("post"), () => "post:failed"),
              ]).then((parts) => { document.getElementById("out").textContent = "done " + parts.join(" | "); });`,
            ),
          );
          return;
        default:
          res.statusCode = 404;
          res.end(page("not found"));
      }
    });
    server.on("upgrade", (req, socket) => {
      const key = `UPGRADE ${new URL(req.url ?? "/", "http://fixture").pathname}`;
      hits.set(key, hitCount(key) + 1);
      socket.destroy();
    });
    // Dual-stack, so `[::1]` serves a different site than `127.0.0.1` and its iframe runs out of process.
    server.listen(0, "::");
    await once(server, "listening");
    const { port } = server.address() as net.AddressInfo;
    origin = `http://127.0.0.1:${port}`;
    crossSiteOrigin = `http://[::1]:${port}`;
  });

  afterAll(async () => {
    await Promise.allSettled(browsers.map((b) => b.close()));
    for (const res of pendingSlow) res.destroy();
    server.close();
    await sleep(100);
    for (const b of browsers) expect(b.liveTrackedPids).toEqual([]);
  });

  const mutate = async (session: BrowserSession): Promise<string> => {
    await session.goto(`${origin}/mutate`);
    const done = await session.act({ op: "waitFor", text: "done", timeoutMs: 10_000 });
    if (!done.ok) throw new Error("mutate page never finished");
    return String((await session.act({ op: "extract", selector: "#out" })).value);
  };

  test("raceSession: fastest branch wins, losers are aborted and closed, parent untouched", async () => {
    const { browser, parent } = await login("tenant-race");
    const signals: AbortSignal[] = [];

    const result = await raceSession(parent, [
      async (s, ctx) => {
        signals[ctx.index] = ctx.signal;
        return titleOf(s, `${origin}/slow`);
      },
      async (s, ctx) => {
        signals[ctx.index] = ctx.signal;
        return titleOf(s, `${origin}/fast`);
      },
      async (_s, ctx) => {
        signals[ctx.index] = ctx.signal;
        throw new Error("branch 2 fails");
      },
    ]);

    expect(result).toMatchObject({
      winnerIndex: 1,
      value: `fast:${SECRET_SID}`,
      branchCount: 3,
      forkMode: "state",
      blockedMutations: 0,
    });
    expect(result.durationMs).toBeGreaterThan(0);
    expect("winner" in result).toBe(false);
    expect(signals[0]?.aborted).toBe(true);
    expect(signals[1]?.aborted).toBe(false);
    await expectOnlyParentAlive(browser, parent);
  }, 90_000);

  test("read-only guard blocks speculative POSTs by default; allowMutations lets them through", async () => {
    const { browser, parent } = await login("tenant-guard");
    serverPostCount = 0;

    const [guarded] = await branchSession(parent, [mutate]);
    expect(guarded?.status).toBe("fulfilled");
    if (guarded?.status !== "fulfilled") throw new Error("guarded branch rejected");
    expect(guarded.value).toContain(`get:{"sid":"${SECRET_SID}"}`);
    expect(guarded.value).toContain("post:failed");
    expect(guarded.blockedMutations).toBeGreaterThanOrEqual(1);
    expect(guarded.forkMode).toBe("state");
    expect(serverPostCount).toBe(0);

    const [allowed] = await branchSession(parent, [mutate], { allowMutations: true });
    if (allowed?.status !== "fulfilled") throw new Error("mutating branch rejected");
    expect(allowed.value).toContain('post:{"posted":true}');
    expect(allowed.blockedMutations).toBe(0);
    expect(serverPostCount).toBe(1);
    expect(SPECULATIVE_MUTATION_BLOCKED).toBe("readonly_egress_blocked");
    await expectOnlyParentAlive(browser, parent);
  }, 90_000);

  test("a page that POSTs on load sends 0 POSTs while forking: the guard is armed before hydration", async () => {
    const { browser, parent } = await login("tenant-onload");
    await parent.goto(`${origin}/onload-post`);
    await parent.act({ op: "waitFor", text: "onload:", timeoutMs: 10_000 });
    expect(hitCount("POST /onload-hit")).toBeGreaterThanOrEqual(1);
    hits.clear();

    const readOnload = async (s: BrowserSession) => {
      const done = await s.act({ op: "waitFor", text: "onload:", timeoutMs: 10_000 });
      if (!done.ok) throw new Error("onload page never finished");
      return String((await s.act({ op: "extract", selector: "#out" })).value);
    };
    const outcomes = await branchSession(parent, [readOnload, readOnload]);
    for (const outcome of outcomes) {
      if (outcome.status !== "fulfilled") throw outcome.reason;
      expect(outcome.value).toBe("onload:failed");
      expect(outcome.blockedMutations).toBeGreaterThanOrEqual(1);
    }
    const raced = await raceSession(parent, [readOnload, readOnload]);
    expect(raced.value).toBe("onload:failed");
    expect(raced.blockedMutations).toBeGreaterThanOrEqual(1);
    await sleep(300);
    expect(hitCount("POST /onload-hit")).toBe(0);
    expect(writeHits()).toBe(0);
    await expectOnlyParentAlive(browser, parent);
  }, 90_000);

  test("WebSockets, sendBeacon, worker fetches, and OOPIF POSTs are blocked; allowMutations sends them", async () => {
    const { browser, parent } = await login("tenant-channels");
    const sideChannels = async (s: BrowserSession) => {
      await s.goto(`${origin}/side-channels`);
      const done = await s.act({ op: "waitFor", text: "done", timeoutMs: 10_000 });
      if (!done.ok) throw new Error("side-channel page never finished");
      // The iframe's POST and the beacon are fire-and-forget; give them time to reach the server.
      await sleep(1_000);
      return JSON.parse(String((await s.act({ op: "extract", selector: "#out" })).value).slice(5)) as Record<
        string,
        string
      >;
    };

    hits.clear();
    const [guarded] = await branchSession(parent, [sideChannels]);
    if (guarded?.status !== "fulfilled") throw guarded?.reason;
    expect(guarded.value.worker).toBe("worker:failed");
    expect(guarded.value.ws).not.toBe("open");
    expect(hitCount("GET /frame-post")).toBe(1);
    expect(hitCount("GET /worker.js")).toBe(1);
    expect(hitCount("UPGRADE /ws")).toBe(0);
    expect(hitCount("POST /beacon")).toBe(0);
    expect(hitCount("POST /worker-post")).toBe(0);
    expect(hitCount("POST /frame-hit")).toBe(0);
    expect(writeHits()).toBe(0);
    expect(guarded.blockedMutations).toBeGreaterThanOrEqual(3);

    hits.clear();
    const [allowed] = await branchSession(parent, [sideChannels], { allowMutations: true });
    if (allowed?.status !== "fulfilled") throw allowed?.reason;
    expect(allowed.value.worker).toBe("worker:200");
    expect(hitCount("UPGRADE /ws")).toBe(1);
    expect(hitCount("POST /beacon")).toBe(1);
    expect(hitCount("POST /worker-post")).toBe(1);
    expect(hitCount("POST /frame-hit")).toBe(1);
    expect(allowed.blockedMutations).toBe(0);
    await expectOnlyParentAlive(browser, parent);
  }, 90_000);

  test("branchSession outcomes, accept, all-rejected AggregateError, timeout, keepWinner, range checks", async () => {
    const { browser, parent } = await login("tenant-branch");

    await expect(branchSession(parent, [])).rejects.toBeInstanceOf(RangeError);
    const tooMany = Array.from({ length: 17 }, () => async () => 0);
    await expect(raceSession(parent, tooMany)).rejects.toBeInstanceOf(RangeError);

    const outcomes = await branchSession(
      parent,
      [
        (s) => titleOf(s, `${origin}/fast`),
        async () => {
          throw new Error("nope");
        },
        (s) => titleOf(s, `${origin}/slow`),
      ],
      { timeoutMs: 2_000 },
    );
    expect(outcomes.map((o) => [o.index, o.status])).toEqual([
      [0, "fulfilled"],
      [1, "rejected"],
      [2, "rejected"],
    ]);
    const [first, second, third] = outcomes;
    if (first?.status === "fulfilled") expect(first.value).toBe(`fast:${SECRET_SID}`);
    if (second?.status === "rejected") expect(String(second.reason)).toContain("nope");
    if (third?.status === "rejected") expect((third.reason as DOMException).name).toBe("TimeoutError");
    await sleep(100);
    expect(browser.liveTrackedPids).toHaveLength(1);

    const accepted = await raceSession(
      parent,
      [async () => "fast-but-wrong", async (s) => titleOf(s, `${origin}/whoami`)],
      { accept: (v) => v.startsWith("sid:") },
    );
    expect(accepted).toMatchObject({ winnerIndex: 1, value: `sid:${SECRET_SID}` });

    const allFailed = await settle(
      raceSession(parent, [async () => 1, async () => Promise.reject(new Error("boom"))], {
        accept: (v) => v > 1,
      }),
    );
    expect(allFailed).toBeInstanceOf(AggregateError);
    if (allFailed instanceof AggregateError) {
      expect(allFailed.errors).toHaveLength(2);
      expect(String(allFailed.errors[0])).toContain("accept");
      expect(String(allFailed.errors[1])).toContain("boom");
    }
    await sleep(100);
    expect(browser.liveTrackedPids).toHaveLength(1);

    const kept = await raceSession(parent, [(s) => titleOf(s, `${origin}/fast`)], { keepWinner: true });
    expect(kept.winner.forkMetadata?.parentLeaseId).toBe(parent.lease.leaseId);
    expect(await titleOf(kept.winner, `${origin}/whoami`)).toBe(`sid:${SECRET_SID}`);
    await sleep(100);
    expect(browser.liveTrackedPids).toHaveLength(2);
    await kept.winner.close();

    const aborted = new AbortController();
    aborted.abort(new Error("caller gave up"));
    await expect(branchSession(parent, [async () => 1], { signal: aborted.signal })).rejects.toThrow(
      "caller gave up",
    );
    await expectOnlyParentAlive(browser, parent);
  }, 120_000);
});
