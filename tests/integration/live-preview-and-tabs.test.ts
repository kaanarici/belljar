// SPDX-License-Identifier: Apache-2.0
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createFleetRouterServer } from "@belljar/fleet";
import {
  type BelljarBrowser,
  type BrowserSession,
  createBrowser,
  EgressRefusedError,
  type LiveViewEndpoint,
  TabError,
} from "@belljar/sdk";

const API_KEY = "belljar_sk_live_tabs_test_key_0123456789ab";
const CAP_KEY = "belljar_cap_live_tabs_reader_0123456789ab";

interface DaemonProc {
  origin: string;
  pid: number;
  proc: ChildProcess;
  stop(): Promise<void>;
}

async function spawnDaemon(workDir: string): Promise<DaemonProc> {
  const keyFile = join(workDir, "api.key");
  const capFile = join(workDir, "cap.key");
  const locatorFile = join(workDir, "locator.json");
  writeFileSync(keyFile, `${API_KEY}\n`, { mode: 0o600 });
  writeFileSync(capFile, `${CAP_KEY}\n`, { mode: 0o600 });
  const proc = spawn(
    process.execPath,
    [
      resolve(import.meta.dir, "../../packages/daemon/src/main.ts"),
      ...["--node-id", "live-node", "--host", "127.0.0.1", "--port", "0", "--backend", "local"],
      ...["--max-concurrent", "2", "--warm-pool", "0", "--allow-loopback-egress"],
      ...["--api-key-file", keyFile, "--capacity-key-file", capFile, "--locator-file", locatorFile],
      ...["--journal-db", join(workDir, "journal.sqlite")],
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  let stderr = "";
  proc.stderr?.on("data", (d: Buffer) => {
    stderr += d.toString("utf8");
  });
  const exited = new Promise<void>((r) => proc.once("exit", () => r()));
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try {
      const { url } = JSON.parse(readFileSync(locatorFile, "utf8")) as { url?: string };
      if (url && (await fetch(`${url}/v1/health`).catch(() => null))?.ok) {
        return {
          origin: url,
          pid: proc.pid ?? -1,
          proc,
          async stop() {
            if (proc.exitCode !== null) return;
            proc.kill("SIGTERM");
            await Promise.race([exited, new Promise((r) => setTimeout(r, 5_000))]);
            if (proc.exitCode === null) {
              proc.kill("SIGKILL");
              await exited;
            }
          },
        };
      }
    } catch {
      // daemon still starting
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  proc.kill("SIGKILL");
  throw new Error(`daemon failed to start: ${stderr}`);
}

/** Live descendant PIDs of `rootPid` (the daemon's Chrome processes). */
function descendantPids(rootPid: number): number[] {
  const rows = execFileSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8" })
    .trim()
    .split("\n")
    .map((line) => line.trim().split(/\s+/).map(Number));
  const out: number[] = [];
  const frontier = [rootPid];
  while (frontier.length > 0) {
    const parent = frontier.pop();
    for (const [pid, ppid] of rows) {
      if (ppid === parent && pid !== undefined) {
        out.push(pid);
        frontier.push(pid);
      }
    }
  }
  return out;
}

async function waitFor(check: () => boolean, timeoutMs = 5_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return check();
}

interface SseFrame {
  data: string;
  width: number;
  height: number;
}

/** Opens the SSE stream, returns its mode header, first JPEG frame, and the still-open reader. */
async function readFirstFrame(streamUrl: string, token: string) {
  const res = await fetch(streamUrl, { headers: { authorization: `Bearer ${token}` } });
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toContain("text/event-stream");
  if (!res.body) throw new Error("stream has no body");
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buf = "";
  const mode = res.headers.get("x-belljar-live-view");
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const { value, done } = await reader.read();
    if (done) throw new Error("stream ended before a frame");
    buf += value;
    for (let i = buf.indexOf("\n\n"); i >= 0; i = buf.indexOf("\n\n")) {
      const block = buf.slice(0, i);
      buf = buf.slice(i + 2);
      const event = /^event: (.+)$/m.exec(block)?.[1];
      const data = /^data: (.+)$/m.exec(block)?.[1];
      if (event === "frame" && data) return { mode, frame: JSON.parse(data) as SseFrame, reader };
    }
  }
  throw new Error("no frame within 10s");
}

/** Reads until the stream closes; true when the server ended it within the timeout. */
async function streamEnds(reader: ReadableStreamDefaultReader<string>, timeoutMs = 5_000): Promise<boolean> {
  const timeout = new Promise<"timeout">((r) => setTimeout(() => r("timeout"), timeoutMs));
  for (;;) {
    const next = await Promise.race([reader.read(), timeout]);
    if (next === "timeout") return false;
    if (next.done) return true;
  }
}

function expectJpeg(frame: SseFrame): void {
  const bytes = Buffer.from(frame.data, "base64");
  expect(bytes.length).toBeGreaterThan(100);
  expect([bytes[0], bytes[1], bytes[2]]).toEqual([0xff, 0xd8, 0xff]);
}

/**
 * Loads the embeddable viewer in a real Chrome tab: its inline script must parse, consume the SSE stream,
 * decode a JPEG into the <img>, clear the status line (a caught runtime error would show "disconnected"),
 * and scrub the token from the URL fragment.
 */
async function expectViewerRenders(viewers: BelljarBrowser, live: LiveViewEndpoint): Promise<void> {
  const html = await (await fetch(live.url.split("#")[0] ?? "")).text();
  const scripts = [...html.matchAll(/<script nonce="[^"]+">([\s\S]*?)<\/script>/g)].map((m) => m[1] ?? "");
  expect(scripts).toHaveLength(1);
  for (const src of scripts) expect(() => new Function(src)).not.toThrow();

  await using viewer = await viewers.open({ allow: [new URL(live.url).origin], ttlMs: 30_000 });
  await viewer.goto(live.url, { waitUntil: "load" });
  const probe = `() => {
    const img = document.getElementById("v");
    return { status: document.getElementById("s")?.textContent, decoded: img?.naturalWidth ?? 0,
      src: img?.src.slice(0, 23) ?? "", hash: location.hash };
  }`;
  let state: { status?: string; decoded: number; src: string; hash: string } | undefined;
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    state = (await viewer.act({ op: "eval", fn: probe })).value as typeof state;
    if (state && state.decoded > 0) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  expect(state).toEqual({
    status: "",
    decoded: expect.any(Number),
    src: "data:image/jpeg;base64,",
    hash: "",
  });
  expect(state?.decoded).toBeGreaterThan(0);
}

/** Multi-tab lifecycle shared by the local and remote (FleetRouter -> daemon) sessions. */
async function exerciseTabs(session: BrowserSession, origin: string): Promise<void> {
  await session.goto(`${origin}/one`);
  const [first, ...rest] = await session.tabs();
  expect(rest).toEqual([]);
  if (!first) throw new Error("no initial tab");
  expect(first.active).toBe(true);
  expect(first.url).toBe(`${origin}/one`);

  const refused = await session.newTab("https://blocked.test/secret").catch((e: unknown) => e);
  expect(refused).toBeInstanceOf(EgressRefusedError);
  expect(await session.tabs()).toEqual([first]);

  const second = await session.newTab(`${origin}/two`);
  expect(second).toMatchObject({ url: `${origin}/two`, title: "Tab Two", active: true });
  expect((await session.tabs()).map((t) => [t.targetId, t.active])).toEqual(
    expect.arrayContaining([
      [first.targetId, false],
      [second.targetId, true],
    ]),
  );
  expect((await session.snapshot({ diff: false })).title).toBe("Tab Two");

  expect(await session.switchTab(first.targetId)).toMatchObject({ targetId: first.targetId, active: true });
  expect((await session.snapshot({ diff: false })).title).toBe("Tab One");

  const foreign = await session.switchTab("F00DF00DF00DF00DF00DF00DF00DF00D").catch((e: unknown) => e);
  expect(foreign).toBeInstanceOf(TabError);
  expect((foreign as TabError).reason).toBe("tab_not_found");

  await session.closeTab(second.targetId);
  expect((await session.tabs()).map((t) => t.targetId)).toEqual([first.targetId]);

  // Closing the active tab activates the remaining one.
  const third = await session.newTab(`${origin}/two`);
  await session.closeTab(third.targetId);
  const [only] = await session.tabs();
  expect(only).toMatchObject({ targetId: first.targetId, active: true });
  expect((await session.snapshot({ diff: false })).title).toBe("Tab One");

  const last = await session.closeTab(first.targetId).catch((e: unknown) => e);
  expect(last).toBeInstanceOf(TabError);
  expect((last as TabError).reason).toBe("last_tab");
}

describe("multi-tab sessions and embeddable live view (local + FleetRouter -> daemon)", () => {
  let fixture: http.Server;
  let fixtureOrigin = "";
  let workDir = "";
  let daemon: DaemonProc;

  beforeAll(async () => {
    fixture = http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      const title = req.url === "/two" ? "Tab Two" : "Tab One";
      res.end(`<!doctype html><html><head><title>${title}</title></head><body style="margin:0">
        <button id="go" type="button" style="position:fixed;left:0;top:0;width:400px;height:300px">Bump</button>
        <div id="cnt" style="position:fixed;top:320px">count=0</div>
        <script>let c = 0; document.getElementById("go").addEventListener("click", () => {
          document.getElementById("cnt").textContent = "count=" + (++c); });</script></body></html>`);
    });
    fixture.listen(0, "127.0.0.1");
    await once(fixture, "listening");
    fixtureOrigin = `http://127.0.0.1:${(fixture.address() as net.AddressInfo).port}`;
    workDir = mkdtempSync(join(tmpdir(), "belljar-live-tabs-"));
    daemon = await spawnDaemon(workDir);
  }, 20_000);

  afterAll(async () => {
    await daemon?.stop();
    await new Promise<void>((r) => fixture?.close(() => r()));
    if (workDir) rmSync(workDir, { recursive: true, force: true });
  });

  test("local: tab lifecycle with egress refusal, plus local live view watch/interactive parity", async () => {
    const browser = createBrowser({ warmPoolSize: 0, maxConcurrent: 2 });
    try {
      const session = await browser.open({ allow: [fixtureOrigin], ttlMs: 60_000 });
      await exerciseTabs(session, fixtureOrigin);

      const watch = await session.openLiveView();
      expect(watch.mode).toBe("watch");
      expect(watch.url).toStartWith("http://127.0.0.1:");
      const page = await fetch(watch.url.split("#")[0] ?? "");
      expect(page.status).toBe(200);
      expect(page.headers.get("x-frame-options")).toBeNull();
      expect(page.headers.get("content-security-policy")).toContain("script-src 'nonce-");
      const first = await readFirstFrame(watch.streamUrl, watch.token);
      expect(first.mode).toBe("watch");
      expectJpeg(first.frame);
      await expectViewerRenders(browser, watch);
      const denied = await fetch(watch.inputUrl, {
        method: "POST",
        headers: { authorization: `Bearer ${watch.token}`, "content-type": "application/json" },
        body: JSON.stringify({ type: "click", x: 50, y: 50 }),
      });
      expect(denied.status).toBe(403);

      const live = await session.openLiveView({ mode: "interactive" });
      const seqBefore = session.humanInteractionSeq;
      const clicked = await fetch(live.inputUrl, {
        method: "POST",
        headers: { authorization: `Bearer ${live.token}`, "content-type": "application/json" },
        body: JSON.stringify({ type: "click", x: 50, y: 50 }),
      });
      expect(clicked.status).toBe(200);
      expect(session.humanInteractionSeq).toBeGreaterThan(seqBefore);
      expect((await session.searchSnapshot("count=1")).matchedLines).toBeGreaterThan(0);

      await live.close();
      expect(await streamEnds(first.reader, 100)).toBe(false);
      expect(
        (await fetch(live.streamUrl, { headers: { authorization: `Bearer ${live.token}` } })).status,
      ).toBe(401);

      await session.close();
      expect(watch.isClosed).toBe(true);
      expect(await streamEnds(first.reader)).toBe(true);
    } finally {
      await browser.close();
    }
    expect(browser.liveTrackedPids).toEqual([]);
  }, 60_000);

  test("remote: tabs + live view through FleetRouter -> daemon, revocation, and zero leaked Chrome PIDs", async () => {
    const router = createFleetRouterServer({
      nodes: [{ nodeId: "live-node", origin: daemon.origin, capacityKey: CAP_KEY }],
      keyring: { activeKid: "rk1", keys: { rk1: "live-tabs-hmac-signing-secret-material-v1" } },
      intentsDbPath: ":memory:",
      authTokens: [{ key: API_KEY, tenantId: "live-tabs", keyId: "default" }],
      pollIntervalMs: 60_000,
    });
    await router.router.pool.pollAllNow();
    const browser = createBrowser({ endpoint: router.origin, apiKey: API_KEY });
    const viewers = createBrowser({ warmPoolSize: 0, maxConcurrent: 1 });
    try {
      const session = await browser.open({ allow: [fixtureOrigin], ttlMs: 60_000 });
      expect(descendantPids(daemon.pid).length).toBeGreaterThan(0);
      await exerciseTabs(session, fixtureOrigin);

      // Watch: router-origin, iframe-embeddable viewer; JPEG frames over SSE; input refused.
      const watch = await session.openLiveView({ mode: "watch", ttlMs: 30_000, fps: 10 });
      expect(watch.url).toStartWith(`${router.origin}/v1/leases/v1.rk1.`);
      expect(watch.url).toContain("/live#token=");
      expect(watch.streamUrl.startsWith(router.origin)).toBe(true);
      const page = await fetch(watch.url.split("#")[0] ?? "");
      expect(page.status).toBe(200);
      expect(page.headers.get("content-type")).toContain("text/html");
      expect(page.headers.get("x-frame-options")).toBeNull();
      const csp = page.headers.get("content-security-policy") ?? "";
      expect(csp).toContain("default-src 'none'");
      expect(csp).not.toContain("frame-ancestors");
      const html = await page.text();
      expect(html).not.toMatch(/<script[^>]+src=/);
      expect(html).not.toContain(watch.token);
      await expectViewerRenders(viewers, watch);

      // A live_view token reaches only the viewer routes, never lease status.
      const leaseUrl = watch.url.split("/live#")[0] ?? "";
      const status = await fetch(leaseUrl, { headers: { authorization: `Bearer ${watch.token}` } });
      expect(status.status).toBe(403);

      const watched = await readFirstFrame(watch.streamUrl, watch.token);
      expect(watched.mode).toBe("watch");
      expectJpeg(watched.frame);
      const watchInput = await fetch(watch.inputUrl, {
        method: "POST",
        headers: { authorization: `Bearer ${watch.token}`, "content-type": "application/json" },
        body: JSON.stringify({ type: "click", x: 50, y: 50 }),
      });
      expect(watchInput.status).toBe(403);
      const wrong = await fetch(watch.streamUrl, {
        headers: { authorization: `Bearer ${watch.token.slice(0, -4)}AAAA` },
      });
      expect(wrong.status).toBe(401);
      expect((await fetch(watch.streamUrl)).status).toBe(401);

      // Interactive: authenticated click reaches the page and bumps humanInteractionSeq.
      const live = await session.openLiveView({ mode: "interactive" });
      expect(live.mode).toBe("interactive");
      await session.snapshot({ diff: false });
      const seqBefore = session.humanInteractionSeq;
      const clicked = await fetch(live.inputUrl, {
        method: "POST",
        headers: { authorization: `Bearer ${live.token}`, "content-type": "application/json" },
        body: JSON.stringify({ type: "click", x: 50, y: 50 }),
      });
      expect(clicked.status).toBe(200);
      const { humanInteractionSeq } = (await clicked.json()) as { humanInteractionSeq: number };
      expect(humanInteractionSeq).toBeGreaterThan(seqBefore);
      expect((await session.searchSnapshot("count=1")).matchedLines).toBeGreaterThan(0);
      expect(session.humanInteractionSeq).toBe(humanInteractionSeq);

      // live.close() revokes immediately: open stream is cut, new requests are refused.
      const interactiveStream = await readFirstFrame(live.streamUrl, live.token);
      await live.close();
      expect(await streamEnds(interactiveStream.reader)).toBe(true);
      const afterClose = await fetch(live.inputUrl, {
        method: "POST",
        headers: { authorization: `Bearer ${live.token}`, "content-type": "application/json" },
        body: JSON.stringify({ type: "click", x: 50, y: 50 }),
      });
      expect([401, 410]).toContain(afterClose.status);

      // session.close() ends the lease: remaining grants die and the watch stream ends.
      const second = await session.openLiveView({ mode: "interactive" });
      await session.close();
      expect(await streamEnds(watched.reader)).toBe(true);
      const afterEnd = await fetch(second.inputUrl, {
        method: "POST",
        headers: { authorization: `Bearer ${second.token}`, "content-type": "application/json" },
        body: JSON.stringify({ type: "click", x: 50, y: 50 }),
      });
      expect([401, 410]).toContain(afterEnd.status);
      const watchAfterEnd = await fetch(watch.streamUrl, {
        headers: { authorization: `Bearer ${watch.token}` },
      });
      expect([401, 410]).toContain(watchAfterEnd.status);

      expect(await waitFor(() => descendantPids(daemon.pid).length === 0)).toBe(true);
    } finally {
      await browser.close();
      await viewers.close();
      await router.close();
    }
  }, 90_000);
});
