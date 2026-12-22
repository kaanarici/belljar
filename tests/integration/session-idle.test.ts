// SPDX-License-Identifier: Apache-2.0
// A session nobody uses ends long before a day is over; one somebody uses, in any way, does not.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type BrowserSession, createBrowser, RemoteLeaseProvider } from "@belljar/sdk";
import { startClients } from "./clients.ts";

const DAY = 24 * 60 * 60_000;
const IDLE = 2_500;
const NOBODY = "nobody used it for 30 minutes";
const repo = join(import.meta.dir, "../..");
const apiKey = "belljar_sk_session_idle_0123456789";
const site = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: () =>
    new Response("<!doctype html><title>Idle</title>", { headers: { "content-type": "text/html" } }),
});
const origin = site.url.origin;
// Short, because session owners put unix sockets under it.
const root = mkdtempSync("/tmp/bj-idle-");
let clients: ReturnType<typeof startClients>;
beforeAll(() => {
  process.env.BELLJAR_TEST_SESSION_IDLE_MS = String(IDLE);
  clients = startClients();
});
afterAll(async () => {
  delete process.env.BELLJAR_TEST_SESSION_IDLE_MS;
  await clients?.close();
  site.stop(true);
  rmSync(root, { recursive: true, force: true });
});

const until = async (ok: () => Promise<boolean> | boolean, ms: number) => {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(50)) if (await ok()) return true;
  return false;
};

for (const where of ["local", "server"] as const) {
  test(`${where}: calls, a silent driver, a viewer and an open review each keep a session, and then nothing does`, async () => {
    const browser = clients.sdk(where);
    const session: BrowserSession = await browser.open({ allow: [origin], ttlMs: DAY });
    const { leaseId } = session.lease;
    // Asked without using the session.
    const ended = async () =>
      browser.provider instanceof RemoteLeaseProvider
        ? browser.provider.hasEnded(leaseId)
        : (browser.provider.endsAt?.(leaseId)?.atMs ?? 0) <= Date.now();
    const survives = async () => {
      await Bun.sleep(2 * IDLE);
      expect(await ended()).toBe(false);
    };

    await session.goto(origin);
    for (let i = 0; i < 5; i++) {
      await Bun.sleep(IDLE / 2);
      expect((await session.snapshot()).title).toBe("Idle");
    }

    const endpoint = await session.openCdpEndpoint({ role: "observer", ttlMs: DAY });
    const driver = new WebSocket(endpoint.wsUrl, { headers: endpoint.headers } as never);
    await new Promise((resolve, reject) => {
      driver.onopen = resolve;
      driver.onerror = reject;
    });
    await survives();
    driver.close();

    const watching = await session.openLiveView({ mode: "watch", ttlMs: DAY });
    const leave = new AbortController();
    const stream = await fetch(watching.streamUrl, {
      headers: { authorization: `Bearer ${watching.token}` },
      signal: leave.signal,
    });
    expect(stream.status).toBe(200);
    // A viewer that stops reading is cut off, and so is not one.
    const watched = stream.arrayBuffer().catch(() => {});
    await survives();
    leave.abort();
    await watched;

    // Nobody has opened the link yet: the person was asked, and may still come.
    const review = await session.openLiveView({ mode: "interactive", ttlMs: 60_000 });
    await survives();
    await review.close();

    expect(await until(ended, IDLE + 5_000)).toBe(true);
    await expect(session.snapshot()).rejects.toThrow(NOBODY);
    await expect(session.goto(origin)).rejects.toMatchObject({ reason: "idle_expired" });
    expect(await session.close()).toMatchObject({ reason: "idle_expired" });
  }, 90_000);
}

test("MCP and the shell say why it ended, and count it as gone", async () => {
  const call = clients.mcp();
  const opened = await call("browser_open", { url: origin, allow: [origin], ttlMs: DAY });
  const cli = clients.cli("idle");
  expect((await cli("open", origin, "--ttl-ms", String(DAY))).code).toBe(0);
  await Bun.sleep(IDLE + 1_500);

  const late = await call("browser_snapshot", { sessionId: opened.data.sessionId });
  expect(late.isError).toBe(true);
  expect(late.text).toContain("session_expired");
  expect(late.text).toContain(NOBODY);
  expect(JSON.parse((await call("browser_sessions", {})).text)).toEqual([]);

  const run = await cli("snapshot");
  expect(run.err + run.out).toContain(NOBODY);
  // The name is free again, although the time it asked for is not over.
  expect((await cli("open", origin)).code).toBe(0);
  await Bun.sleep(IDLE + 1_500);
  const reopened = await cli("open", origin);
  expect(reopened).toMatchObject({ code: 0 });
  await cli("close");
}, 90_000);

describe.each(["with", "without"])("%s session helpers", (mode) => {
  const start = async (dir: string) => {
    const args = ["--port", "0", "--max-concurrent", "1", "--allow-loopback-egress"];
    if (mode === "with") args.push("--owner-dir", join(dir, "o"));
    const daemon = Bun.spawn([process.execPath, join(repo, "packages/cli/src/cli.ts"), "daemon", ...args], {
      env: {
        ...process.env,
        BELLJAR_DAEMON_API_KEY: apiKey,
        BELLJAR_HOME: join(dir, "h"),
        TMPDIR: dir,
        BELLJAR_TEST_SESSION_IDLE_MS: "6000",
      },
      stdout: "pipe",
      stderr: "ignore",
    });
    let out = "";
    for await (const chunk of daemon.stdout) {
      out += new TextDecoder().decode(chunk);
      if (out.includes("\n")) break;
    }
    return { daemon, url: (JSON.parse(out) as { url: string }).url };
  };

  test("a client that dies with a day-long session gives the only place back", async () => {
    const dir = mkdtempSync(join(root, "d-"));
    let { daemon, url } = await start(dir);
    try {
      const script = join(repo, "tests/integration", `.idle-client-${crypto.randomUUID()}.ts`);
      writeFileSync(
        script,
        `import { createBrowser } from "@belljar/sdk";
const browser = createBrowser({ endpoint: ${JSON.stringify(url)}, apiKey: ${JSON.stringify(apiKey)} });
const session = await browser.open({ allow: [], ttlMs: ${DAY} });
console.log(session.lease.leaseId);
await Bun.sleep(600_000);`,
      );
      const client = Bun.spawn([process.execPath, script], { stdout: "pipe", stderr: "inherit" });
      let leaseId = "";
      for await (const chunk of client.stdout) {
        leaseId = new TextDecoder().decode(chunk).trim();
        break;
      }
      rmSync(script, { force: true });
      client.kill("SIGKILL");
      await client.exited;
      if (mode === "with") {
        // The session's own process keeps the clock, also when the server in front of it is replaced.
        daemon.kill("SIGKILL");
        await daemon.exited;
        ({ daemon, url } = await start(dir));
      }
      const browser = createBrowser({ endpoint: url, apiKey });
      await expect(browser.open({ allow: [] })).rejects.toThrow("capacity");

      let next: BrowserSession | undefined;
      const opened = await until(async () => {
        next = await browser.open({ allow: [], ttlMs: DAY }).catch(() => undefined);
        return next !== undefined;
      }, 20_000);
      expect(opened).toBe(true);
      const status = await fetch(`${url}/v1/leases/${leaseId}`, {
        headers: { authorization: `Bearer ${apiKey}` },
      });
      expect(await status.json()).toMatchObject({ state: "reaped", retirement: { reason: "idle_expired" } });

      // The next one's client lives, and comes back too late.
      const session = next as BrowserSession;
      const provider = browser.provider as RemoteLeaseProvider;
      expect(await until(() => provider.hasEnded(session.lease.leaseId), 20_000)).toBe(true);
      await expect(session.snapshot()).rejects.toThrow(NOBODY);
    } finally {
      daemon.kill("SIGTERM");
      await daemon.exited;
    }
  }, 90_000);
});
