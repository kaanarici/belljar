import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import type net from "node:net";
import { isProcessAlive } from "@belljar/engine";
import {
  type BelljarBrowser,
  type BrowserSession,
  createBrowser,
  type HibernatedSessionHandle,
  HibernationHandleError,
} from "../src/index.ts";

const SECRET_SID = `sid-${randomBytes(12).toString("hex")}`;

interface WhoAmI {
  sid: string | null;
  user: string | null;
  draft: string | null;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function page(script: string): string {
  return `<!doctype html><html><head><title>pending</title></head><body><script>${script}</script></body></html>`;
}

async function whoami(session: BrowserSession, origin: string, path = "/whoami"): Promise<WhoAmI> {
  await session.goto(`${origin}${path}`);
  return JSON.parse((await session.snapshot()).title);
}

async function expectHandleError(promise: Promise<unknown>, code: HibernationHandleError["code"]) {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(HibernationHandleError);
  if (error instanceof HibernationHandleError) expect(error.code).toBe(code);
}

describe("session.fork / hibernate / browser.resume (real Chrome)", () => {
  let server: http.Server;
  let origin: string;
  const browsers: BelljarBrowser[] = [];
  const reaped: number[] = [];

  const newBrowser = (options: { hibernationKey?: Uint8Array } = {}) => {
    const browser = createBrowser({ warmPoolSize: 0, ...options });
    browsers.push(browser);
    return browser;
  };

  const closeAll = async (sessions: BrowserSession[]) => {
    for (const s of sessions) {
      const receipt = await s.close();
      if (receipt.reapedPid) reaped.push(receipt.reapedPid);
    }
  };

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://fixture");
      const cookieSid = /(?:^|;\s*)sid=([^;]+)/.exec(req.headers.cookie ?? "")?.[1] ?? null;
      res.setHeader("content-type", "text/html; charset=utf-8");
      if (url.pathname === "/login") {
        res.setHeader("set-cookie", `sid=${SECRET_SID}; HttpOnly; Path=/; SameSite=Lax`);
        res.end(page(`localStorage.setItem("user", "alice"); sessionStorage.setItem("draft", "draft-1");`));
        return;
      }
      if (url.pathname === "/set") {
        const sid = url.searchParams.get("sid") ?? "";
        res.setHeader("set-cookie", `sid=${sid}; HttpOnly; Path=/; SameSite=Lax`);
        res.end(page(`localStorage.setItem("user", ${JSON.stringify(url.searchParams.get("user") ?? "")});`));
        return;
      }
      res.end(
        page(`document.title = JSON.stringify({
          sid: ${JSON.stringify(cookieSid)},
          user: localStorage.getItem("user"),
          draft: sessionStorage.getItem("draft"),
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
    await sleep(100);
    for (const pid of reaped) expect(isProcessAlive(pid)).toBe(false);
    for (const b of browsers) expect(b.liveTrackedPids).toEqual([]);
  });

  const login = async (browser: BelljarBrowser, principalId: string): Promise<BrowserSession> => {
    const session = await browser.open({ principalId, allow: [origin] });
    await session.goto(`${origin}/login`);
    return session;
  };

  test("fork(2) clones cookies, storage, and tabs into independent sessions", async () => {
    const browser = newBrowser();
    const parent = await login(browser, "tenant-fork");
    await parent.newTab(`${origin}/whoami?tab=2`);
    const [home] = (await parent.tabs()).filter((t) => !t.url.includes("tab=2"));
    if (home) await parent.switchTab(home.targetId);
    const loggedIn: WhoAmI = { sid: SECRET_SID, user: "alice", draft: "draft-1" };
    expect(await whoami(parent, origin)).toEqual(loggedIn);

    for (const bad of [0, 17, 1.5]) await expect(parent.fork(bad)).rejects.toBeInstanceOf(RangeError);
    await expect(parent.fork(1, { egressPolicy: { allowPublicInternet: true } })).rejects.toThrow(
      /only narrow/,
    );

    const clones = await parent.fork(2);
    expect(clones).toHaveLength(2);
    const [b1, b2] = clones;
    if (!b1 || !b2) throw new Error("fork returned too few sessions");
    try {
      for (const clone of clones) {
        expect(clone.forkMetadata).toMatchObject({ forkMode: "state", parentLeaseId: parent.lease.leaseId });
        expect(clone.lease.principalId).toBe("tenant-fork");
        expect(clone.lease.leaseId).not.toBe(parent.lease.leaseId);
        expect((await clone.snapshot()).title).toBe(JSON.stringify(loggedIn));
        const tabs = await clone.tabs();
        expect(tabs).toHaveLength(2);
        expect(tabs.find((t) => t.active)?.url).toBe(`${origin}/whoami`);
      }
      expect(parent.forkMetadata).toBeUndefined();

      await b1.goto(`${origin}/set?sid=b1-only&user=bob`);
      expect(await whoami(b1, origin)).toEqual({ sid: "b1-only", user: "bob", draft: "draft-1" });
      expect(await whoami(b2, origin)).toEqual(loggedIn);
      expect(await whoami(parent, origin)).toEqual(loggedIn);
    } finally {
      await closeAll([b1, b2, parent]);
    }
    await sleep(100);
    expect(browser.liveTrackedPids).toEqual([]);
  }, 90_000);

  test("hibernate() reaps Chrome and seals state; resume() restores it", async () => {
    const browser = newBrowser();
    const s1 = await login(browser, "tenant-hibernate");
    await s1.goto(`${origin}/whoami?q=1#frag`);
    const [pid1] = browser.liveTrackedPids;
    expect(browser.liveTrackedPids).toHaveLength(1);
    if (pid1 === undefined) throw new Error("no Chrome pid tracked");

    await expect(s1.hibernate({ ttlMs: -1 })).rejects.toBeInstanceOf(RangeError);
    await expect(s1.hibernate({ secretKey: new Uint8Array(16) })).rejects.toBeInstanceOf(RangeError);
    expect(isProcessAlive(pid1)).toBe(true);

    const handle = await s1.hibernate();
    await sleep(100);
    expect(isProcessAlive(pid1)).toBe(false);
    expect(browser.liveTrackedPids).toEqual([]);
    await expect(s1.hibernate()).rejects.toThrow(/closed/);

    const serialized = JSON.stringify(handle);
    for (const secret of [SECRET_SID, "alice", "draft-1", "q=1", "frag", "allowLoopbackOrigins"]) {
      expect(serialized).not.toContain(secret);
      expect(Buffer.from(handle.token, "base64url").toString("latin1")).not.toContain(secret);
    }
    expect(handle).toMatchObject({
      version: 1,
      kind: "state",
      principalId: "tenant-hibernate",
      url: `${origin}/whoami`,
    });
    expect(handle.expiresAtMs - handle.createdAtMs).toBe(24 * 60 * 60 * 1000);

    const s2 = await browser.resume(handle, { principalId: "tenant-hibernate" });
    try {
      expect(s2.lease.principalId).toBe("tenant-hibernate");
      const snap = await s2.snapshot();
      expect(snap.url).toBe(`${origin}/whoami?q=1#frag`);
      expect(JSON.parse(snap.title)).toEqual({ sid: SECRET_SID, user: "alice", draft: "draft-1" });
    } finally {
      await closeAll([s2]);
    }
  }, 90_000);

  test("resume() works across browsers sharing a hibernationKey", async () => {
    const key = randomBytes(32);
    const a = newBrowser({ hibernationKey: key });
    const handle: HibernatedSessionHandle = JSON.parse(
      JSON.stringify(await (await login(a, "tenant-xproc")).hibernate({ ttlMs: 60_000 })),
    );
    await a.close();

    const b = newBrowser({ hibernationKey: new Uint8Array(key) });
    const resumed = await b.resume(handle);
    try {
      expect(await whoami(resumed, origin)).toEqual({ sid: SECRET_SID, user: "alice", draft: "draft-1" });
    } finally {
      await closeAll([resumed]);
    }
  }, 90_000);

  test("tampered, wrong-key, wrong-principal, and expired handles fail closed before launching Chrome", async () => {
    const key = randomBytes(32);
    const source = newBrowser({ hibernationKey: key });
    const handle = await (await login(source, "tenant-secure")).hibernate();
    const shortLived = await (await login(source, "tenant-secure")).hibernate({ ttlMs: 1 });
    await sleep(20);

    const target = newBrowser({ hibernationKey: key });
    const mid = Math.floor(handle.token.length / 2);
    const flipped = handle.token[mid] === "A" ? "B" : "A";
    const tamperedToken = `${handle.token.slice(0, mid)}${flipped}${handle.token.slice(mid + 1)}`;

    await expectHandleError(target.resume({ ...handle, token: tamperedToken }), "auth_failed");
    await expectHandleError(target.resume({ ...handle, principalId: "tenant-evil" }), "auth_failed");
    await expectHandleError(target.resume({ ...handle, expiresAtMs: handle.expiresAtMs + 1 }), "auth_failed");
    await expectHandleError(target.resume({ ...handle, url: `${origin}/evil` }), "auth_failed");
    await expectHandleError(target.resume({ ...handle, token: "!!" }), "invalid_handle");
    await expectHandleError(target.resume(JSON.parse("{}")), "invalid_handle");
    await expectHandleError(target.resume(handle, { principalId: "tenant-other" }), "wrong_principal");
    await expectHandleError(target.resume(handle, { secretKey: randomBytes(32) }), "auth_failed");
    await expectHandleError(newBrowser().resume(handle), "auth_failed");
    await expectHandleError(target.resume(shortLived), "handle_expired");

    expect(target.liveTrackedPids).toEqual([]);
    await sleep(100);
    expect(source.liveTrackedPids).toEqual([]);
  }, 90_000);
});
