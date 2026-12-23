// SPDX-License-Identifier: Apache-2.0
// Ordinary use that is a little careless, or meets bad luck: it ends, and says what happened.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createMcpHandler } from "@belljar/cli";
import { startDaemon } from "@belljar/daemon";
import { createBrowser } from "@belljar/sdk";
import { spawned } from "../../packages/cli/test/cli-harness.ts";
import { KEY } from "../../packages/daemon/test/harness.ts";
import { buildGo, CLIENTS } from "../../packages/sdk/test/clients.ts";

const PAGES: Readonly<Record<string, string>> = {
  "/": `<title>Ready</title><h1>Ready</h1><button onclick="for(;;){}">Stuck</button>`,
  "/half": `<title>Half</title><h1>Half</h1><img src="/never">`,
  "/unstyled": `<link rel="stylesheet" href="/never"><title>Plain</title><button>Go</button>`,
};
const site = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  idleTimeout: 0,
  fetch({ url }) {
    const body = PAGES[new URL(url).pathname];
    if (!body) return new Promise<Response>(() => {});
    return new Response(body, { headers: { "content-type": "text/html" } });
  },
});
const { origin } = site.url;
const start = () =>
  startDaemon({
    nodeId: "careless",
    apiKeys: [{ keyId: "a", key: KEY, principalId: "tenant-a", allowAnyLoopback: true }],
    local: { warmPoolSize: 0, maxConcurrent: 3 },
  });
const daemon = start();
const dir = mkdtempSync(join(tmpdir(), "belljar-careless-"));
beforeAll(buildGo, 300_000);
afterAll(async () => {
  await daemon.close();
  site.stop(true);
  rmSync(dir, { recursive: true, force: true });
});
const failure = (work: Promise<unknown>) =>
  work.then(
    () => "it worked",
    (error: Error) => `${error.name}: ${error.message}`,
  );

describe.each([
  ["here", {}],
  ["on a server", { endpoint: "daemon" }],
] as const)("%s", (_where, { endpoint }: { endpoint?: string }) => {
  const connect = () =>
    createBrowser(endpoint ? { endpoint: daemon.origin, apiKey: KEY } : { warmPoolSize: 0 });

  test("goto() gives back a page that has not finished loading, and none that never came", async () => {
    await using browser = connect();
    await using session = await browser.open({ allow: [origin] });
    expect((await session.goto(origin)).isLoading).toBeUndefined();
    const half = await session.goto(`${origin}/half`, { timeoutMs: 1_500 });
    expect(half).toMatchObject({ isLoading: true, status: 200, receipt: { outcome: "ok" } });
    expect((await session.snapshot()).tree).toContain("Half");
    expect(await failure(session.goto(`${origin}/never`, { timeoutMs: 1_000 }))).toBe(
      `ActionRefusalError: ${origin}/never did not load: navigation timed out after 1 s: the server did not answer`,
    );
    // The page before it is still there and can be used.
    expect((await session.snapshot()).title).toBe("Half");
    expect(await failure(session.goto("example.org"))).toContain("Did you mean https://example.org?");
    expect(await failure(session.newTab("example.org"))).toContain("Did you mean https://example.org?");
    expect(await session.tabs()).toHaveLength(1);
  }, 60_000);

  test("a page in an endless loop: every call ends and says so, and the next page works", async () => {
    await using browser = connect();
    await using session = await browser.open({ allow: [origin] });
    await session.goto(origin);
    const given = Date.now();
    const click = { op: "click", target: { name: "Stuck" } } as const;
    // Called off by its caller, who then goes on.
    const cancelled = await failure(session.act(click, { signal: AbortSignal.timeout(300) }));
    expect(cancelled).not.toBe("it worked");
    expect(await failure(session.snapshot())).toContain("The page is not responding");
    expect(await failure(session.act({ op: "eval", fn: "() => 1" }))).toContain("The eval was not sent");
    expect(await failure(session.screenshot())).toContain("The page is not responding");
    expect(Date.now() - given).toBeLessThan(45_000);
    await session.goto(origin);
    expect((await session.act({ op: "eval", fn: "() => 1 + 1" })).value).toBe(2);
    // Nobody waits for a page to be closed.
    session.act(click).catch(() => {});
    await Bun.sleep(300);
    const closing = Date.now();
    await session.close();
    expect(Date.now() - closing).toBeLessThan(5_000);
  }, 90_000);

  test("a click ends on a page whose styles never come", async () => {
    await using browser = connect();
    await using session = await browser.open({ allow: [origin] });
    expect((await session.goto(`${origin}/unstyled`, { timeoutMs: 1_000 })).isLoading).toBe(true);
    const given = Date.now();
    await failure(session.act({ op: "click", target: { name: "Go" } }));
    expect(Date.now() - given).toBeLessThan(20_000);
  }, 60_000);

  test("to resume what is not paused", async () => {
    await using browser = connect();
    await using session = await browser.open({ allow: [origin] });
    expect(await failure(session.handoff().resume())).toContain("The session is not paused");
  }, 60_000);
});

test("a script may take as long as it wants while the page still answers", async () => {
  await using browser = createBrowser({ warmPoolSize: 0 });
  await using session = await browser.open({ allow: [origin] });
  await session.goto(origin);
  const fn = "() => new Promise((resolve) => setTimeout(resolve, 12_000, 'done'))";
  expect((await session.act({ op: "eval", fn })).value).toBe("done");
}, 60_000);

test("the shell and MCP open a page that never finishes loading", async () => {
  const env = {
    BELLJAR_RUNTIME_DIR: join(dir, "run"),
    BELLJAR_ENDPOINT: daemon.origin,
    BELLJAR_API_KEY: KEY,
  };
  const inShell = async () => {
    const opened = await spawned(["browse", "open", `${origin}/half`], env);
    expect([opened.code, opened.stdout]).toEqual([0, expect.stringContaining("it has not finished loading")]);
    expect((await spawned(["browse", "resume"], env)).stderr).toBe("The session is not paused\n");
    expect((await spawned(["browse", "close"], env)).code).toBe(0);
  };
  const inMcp = async () => {
    const mcp = createMcpHandler({
      allowLoopbackEgress: true,
      createBrowser: () => createBrowser({ endpoint: daemon.origin, apiKey: KEY }),
    });
    const params = { name: "browser_open", arguments: { url: `${origin}/half`, allow: [origin] } };
    const reply = await mcp.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params });
    const { content, isError } = (reply as { result: { content: { text: string }[]; isError?: true } })
      .result;
    await mcp.close();
    expect(isError).toBeUndefined();
    expect(JSON.parse(content[0]?.text ?? "")).toMatchObject({ title: "Half", isLoading: true });
  };
  await Promise.all([inShell(), inMcp()]);
}, 90_000);

describe.each(CLIENTS)("%s, when its server is gone", (_name, connect) => {
  test("says that the session ended, and has nothing left to close", async () => {
    const doomed = start();
    const client = connect(doomed.origin, origin);
    expect(await client.tell("open")).toMatchObject({ ok: true });
    await doomed.close();
    expect((await client.tell("act")).error).toBe(
      `The Belljar server at ${doomed.origin} is gone, so this session ended. Open a new one`,
    );
    expect(await client.tell("end")).toMatchObject({ ok: true });
    expect((await client.tell("open")).error).toBe(
      `The Belljar server at ${doomed.origin} does not answer. Check that it runs there, then try again`,
    );
    expect(await client.tell("close")).toMatchObject({ ok: true });
    await client.stop();
  }, 90_000);

  test("says what may be left where a session can outlive the server, as behind a router", async () => {
    const hidden = start();
    // A router says nothing of what ends with it.
    const router = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 0,
      async fetch(req) {
        const { pathname, search } = new URL(req.url);
        const body = req.method === "GET" ? undefined : await req.arrayBuffer();
        const { method, headers } = req;
        const reply = await fetch(`${hidden.origin}${pathname}${search}`, { method, headers, body });
        const { endsWithServer: _, ...rest } = (await reply.json()) as Record<string, unknown>;
        return Response.json(rest, { status: reply.status });
      },
    });
    const at = router.url.origin;
    const client = connect(at, origin);
    expect(await client.tell("open")).toMatchObject({ ok: true });
    const [lease] = [...hidden.manager.leases.values()];
    await router.stop(true);
    const silent = `The Belljar server at ${at} does not answer`;
    expect((await client.tell("act")).error).toStartWith(silent);
    const { error } = await client.tell("end");
    expect(error).toStartWith(silent);
    expect(error).toContain(`${lease?.leaseId}`);
    await client.stop();
    await hidden.close();
  }, 90_000);
});

test("an agent over MCP hears that the server is gone, and what to call", async () => {
  const doomed = start();
  const mcp = createMcpHandler({
    allowLoopbackEgress: true,
    createBrowser: () => createBrowser({ endpoint: doomed.origin, apiKey: KEY }),
  });
  const call = async (name: string, args: object) => {
    const params = { name, arguments: args };
    const reply = await mcp.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params });
    return JSON.parse((reply as { result: { content: { text: string }[] } }).result.content[0]?.text ?? "");
  };
  const { sessionId } = await call("browser_open", { url: origin, allow: [origin] });
  await doomed.close();
  expect((await call("browser_snapshot", { sessionId })).error).toMatchObject({
    code: "session_lost",
    message: `The Belljar server is gone, so session "${sessionId}" ended. Start a new one with browser_open`,
  });
  expect((await call("browser_snapshot", { sessionId })).error.message).toContain("browser_open starts one");
  await mcp.close();
}, 60_000);

test.each(["SIGINT", "SIGTERM"] as const)(
  "%s leaves no folder and no browser behind",
  async (signal) => {
    // Short, or Chrome has no room for the name of its socket and keeps that elsewhere.
    const own = mkdtempSync("/tmp/bjc-");
    const sdk = resolve(import.meta.dir, "../../packages/sdk/src/index.ts");
    const script = `import { createBrowser } from ${JSON.stringify(sdk)};
    await using browser = createBrowser({ warmPoolSize: 0 }); await using session = await browser.open({ allow: [] });
    console.log("open"); await new Promise((resolve) => setTimeout(resolve, 30_000));`;
    const child = Bun.spawn([process.execPath, "-e", script], {
      env: { ...process.env, TMPDIR: own },
      ...{ stdout: "pipe", stderr: "ignore" },
    });
    const reader = child.stdout.getReader();
    await reader.read();
    expect(readdirSync(own)).not.toBeEmpty();
    child.kill(signal);
    await child.exited;
    expect(child.signalCode).toBe(signal);
    const left = readdirSync(own);
    rmSync(own, { recursive: true, force: true });
    expect(left).toEqual([]);
  },
  30_000,
);
