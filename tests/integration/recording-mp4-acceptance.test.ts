// SPDX-License-Identifier: Apache-2.0
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type ChildProcess, execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type * as Contracts from "@belljar/contracts";
import { type BrowserSession, createBrowser } from "@belljar/sdk";

const API_KEY = "belljar_sk_live_recording_mp4_key_0123456789";
const PROXY_VARS = ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "ALL_PROXY", "all_proxy"];
const hasFfmpeg =
  spawnSync("ffprobe", ["-version"]).status === 0 && spawnSync("ffmpeg", ["-version"]).status === 0;
// Each tab's clicks paint these backgrounds in order; the pixel at (5,5) is the optical oracle.
const TAB_COLORS = [
  ["red", "yellow"],
  ["green", "cyan"],
  ["blue", "magenta"],
] as const;

function cleanEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  for (const key of PROXY_VARS) delete env[key];
  return env;
}

async function spawnDaemon(workDir: string): Promise<{ origin: string; stop(): Promise<void> }> {
  const keyFile = join(workDir, "api.key");
  const locatorFile = join(workDir, "locator.json");
  writeFileSync(keyFile, `${API_KEY}\n`, { mode: 0o600 });
  mkdirSync(join(workDir, "home"), { recursive: true });
  const proc: ChildProcess = spawn(
    process.execPath,
    [
      resolve(import.meta.dir, "../../packages/daemon/src/main.ts"),
      ...["--node-id", "rec-node", "--host", "127.0.0.1", "--port", "0", "--backend", "local"],
      ...["--max-concurrent", "2", "--warm-pool", "0", "--allow-loopback-egress"],
      ...["--api-key-file", keyFile, "--locator-file", locatorFile],
      ...["--journal-db", join(workDir, "journal.sqlite")],
    ],
    { stdio: ["ignore", "ignore", "pipe"], env: cleanEnv({ HOME: join(workDir, "home") }) },
  );
  let stderr = "";
  proc.stderr?.on("data", (d: Buffer) => {
    stderr += d.toString("utf8");
  });
  const exited = new Promise<void>((r) => proc.once("exit", () => r()));
  const stop = async () => {
    if (proc.exitCode !== null) return;
    proc.kill("SIGTERM");
    await Promise.race([exited, new Promise((r) => setTimeout(r, 5_000))]);
    if (proc.exitCode === null) proc.kill("SIGKILL");
    await exited;
  };
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    try {
      const { url } = JSON.parse(readFileSync(locatorFile, "utf8")) as { url?: string };
      if (url && (await fetch(`${url}/v1/health`)).ok) return { origin: url, stop };
    } catch {
      if (proc.exitCode !== null) break;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  await stop();
  throw new Error(`daemon failed to start: ${stderr}`);
}

/** ffprobe facts plus a full decode: a video that fails to decode end to end is not playable. */
function inspect(path: string): { codec: string; pixFmt: string; durationMs: number; decodeErrors: string } {
  const out = execFileSync(
    "ffprobe",
    [
      "-v",
      "error",
      "-select_streams",
      "v:0",
      "-show_entries",
      "stream=codec_name,pix_fmt:format=duration",
    ].concat(["-of", "json", path]),
    { encoding: "utf8" },
  );
  const json = JSON.parse(out) as {
    streams: Array<{ codec_name: string; pix_fmt: string }>;
    format: { duration: string };
  };
  const decode = spawnSync("ffmpeg", ["-v", "error", "-i", path, "-f", "null", "-"], { encoding: "utf8" });
  return {
    codec: json.streams[0]?.codec_name ?? "",
    pixFmt: json.streams[0]?.pix_fmt ?? "",
    durationMs: Number(json.format.duration) * 1000,
    decodeErrors: `${decode.status === 0 ? "" : `exit ${decode.status} `}${decode.stderr}`.trim(),
  };
}

function colorAt(path: string, ms: number): string {
  // On variable-rate video -ss skips the held frame. Read the last pixel at or before the sample.
  const pixels = execFileSync("ffmpeg", [
    ...[
      "-v",
      "error",
      "-i",
      path,
      "-vf",
      `select='lte(t,${(ms / 1000).toFixed(3)})',format=rgb24,crop=1:1:5:5`,
    ],
    ...["-fps_mode", "passthrough", "-f", "rawvideo", "-"],
  ]);
  expect(pixels.length).toBeGreaterThanOrEqual(3);
  const [r = 0, g = 0, b = 0] = pixels.subarray(-3);
  const hi = (v: number) => v > 170;
  const lo = (v: number) => v < 90;
  const name = [
    ["red", hi(r) && lo(g) && lo(b)],
    ["yellow", hi(r) && hi(g) && lo(b)],
    ["green", lo(r) && g > 90 && lo(b)],
    ["cyan", lo(r) && hi(g) && hi(b)],
    ["blue", lo(r) && lo(g) && hi(b)],
    ["magenta", hi(r) && lo(g) && hi(b)],
    ["white", hi(r) && hi(g) && hi(b)],
  ].find(([, match]) => match)?.[0];
  return String(name ?? `rgb(${r},${g},${b})`);
}

interface Click {
  tab: number;
  color: string;
  beforeMs: number;
  afterMs: number;
}

async function verifyVideos(
  session: BrowserSession,
  out: string,
  manifest: Contracts.RecordingManifest,
  startedAtMs: number,
  tabIds: string[],
  born: number[],
  died: number[],
  clicks: Click[],
) {
  const startBefore = born[0] ?? 0;
  const videos: Contracts.RecordingVideoExport[] = [];
  for (const [tab, tabId] of tabIds.entries()) {
    const video = await session.exportRecordingVideo(join(out, `tab-${tab}.mp4`), { tabId });
    videos.push(video);
    const info = inspect(video.path);
    expect({ codec: info.codec, pixFmt: info.pixFmt, decodeErrors: info.decodeErrors }).toEqual({
      codec: "h264",
      pixFmt: "yuv420p",
      decodeErrors: "",
    });
    const lifetimeMs = (died[tab] ?? 0) - (born[tab] ?? 0);
    console.log(`[n2] tab ${tab} video=${info.durationMs.toFixed(0)}ms lifetime=${lifetimeMs}ms`);
    expect(Math.abs(info.durationMs - lifetimeMs)).toBeLessThan(1_000);
  }
  const whole = await session.exportRecordingVideo(join(out, "session.mp4"));
  expect(Math.abs(inspect(whole.path).durationMs - ((died[0] ?? 0) - startBefore))).toBeLessThan(1_000);

  for (const c of clicks) {
    const tabId = tabIds[c.tab];
    // Manifest offsets: the tab's first frame after the click starts lands within the click's receipt window.
    const frame = manifest.frames.find((f) => f.tabId === tabId && f.capturedAtMs >= c.beforeMs);
    expect(frame?.capturedAtMs ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(c.afterMs + 1_000);
    // Optical: 300 ms after the click the tab's own video and the session video show its new color.
    const video = videos[c.tab];
    if (!video) throw new Error(`Missing video for tab ${c.tab}`);
    const tabAt = c.afterMs + 300 - startedAtMs - video.startOffsetMs;
    const wholeAt = c.afterMs + 300 - startedAtMs - whole.startOffsetMs;
    expect(tabAt).toBeLessThan(video.durationMs);
    expect(wholeAt).toBeLessThan(whole.durationMs);
    expect({ click: c.color, tab: colorAt(video.path, tabAt) }).toEqual({
      click: c.color,
      tab: c.color,
    });
    expect(colorAt(whole.path, wholeAt)).toBe(c.color);
  }
}

function browseCli(env: NodeJS.ProcessEnv) {
  const cliEntry = resolve(import.meta.dir, "../../packages/cli/src/cli.ts");
  // Async on purpose: the fixture server lives in this process and must keep serving during the CLI run.
  return async (args: string[]) => {
    const child = spawn(process.execPath, [cliEntry, "browse", ...args, "--session", "rec", "--json"], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (d: Buffer) => {
      stdout += d.toString("utf8");
    });
    child.stderr?.on("data", (d: Buffer) => {
      stderr += d.toString("utf8");
    });
    const [status] = (await once(child, "exit")) as [number | null];
    return { status, json: JSON.parse(stdout.trim() || "{}") as Record<string, unknown>, stderr };
  };
}

describe("multi-tab recording exports playable MP4 per tab (daemon + SDK remote + CLI)", () => {
  let fixture: http.Server;
  let origin = "";
  let workDir = "";
  let daemon: { origin: string; stop(): Promise<void> };

  beforeAll(async () => {
    fixture = http.createServer((req, res) => {
      const tab = Number(/\/tab\/(\d)/.exec(req.url ?? "")?.[1] ?? 0);
      const colors = JSON.stringify(TAB_COLORS[tab] ?? []);
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(`<!doctype html><html><head><title>Tab ${tab}</title></head><body style="margin:0;background:#fff">
        <button id="go" type="button" style="position:fixed;left:40px;top:200px;width:300px;height:120px">Paint</button>
        <script>let i = 0; const colors = ${colors}; document.getElementById("go").addEventListener("click", () => {
          document.body.style.background = colors[i++ % colors.length]; });</script></body></html>`);
    });
    fixture.listen(0, "127.0.0.1");
    await once(fixture, "listening");
    origin = `http://127.0.0.1:${(fixture.address() as net.AddressInfo).port}`;
    workDir = mkdtempSync(join(tmpdir(), "belljar-rec-mp4-"));
    daemon = await spawnDaemon(workDir);
  }, 30_000);

  afterAll(async () => {
    await daemon?.stop();
    await new Promise<void>((r) => fixture?.close(() => r()));
    if (workDir) rmSync(workDir, { recursive: true, force: true });
  }, 30_000);

  test.skipIf(!hasFfmpeg)(
    "SDK remote: three tabs, per-tab MP4 length and color timeline match the run",
    async () => {
      const browser = createBrowser({ endpoint: daemon.origin, apiKey: API_KEY });
      try {
        const session = await browser.open({ allow: [origin], ttlMs: 120_000 });
        await session.goto(`${origin}/tab/0`);
        const out = join(workDir, "sdk");
        const notEnabled = await session.exportRecordingVideo(join(out, "x.mp4")).catch((e: unknown) => e);
        expect((notEnabled as { code?: string }).code).toBe("recording_not_enabled");

        const startBefore = Date.now();
        const started = await session.startRecording({ maxFrames: 5_000, maxBytes: 128 * 1024 * 1024 });
        const [first] = await session.tabs();
        const tabIds = [first?.targetId ?? ""];
        const born = [startBefore, 0, 0];
        const died = [0, 0, 0];
        const clicks: Click[] = [];
        const click = async (session: BrowserSession, tab: number, n: number) => {
          const beforeMs = Date.now();
          await session.act({ op: "click", target: "#go" });
          clicks.push({ tab, color: TAB_COLORS[tab]?.[n] ?? "", beforeMs, afterMs: Date.now() });
          await new Promise((r) => setTimeout(r, 500));
        };
        await click(session, 0, 0);
        for (const tab of [1, 2]) {
          born[tab] = Date.now();
          tabIds[tab] = (await session.newTab(`${origin}/tab/${tab}`)).targetId;
          await click(session, tab, 0);
        }
        await session.switchTab(tabIds[0] ?? "");
        await click(session, 0, 1);
        await session.switchTab(tabIds[1] ?? "");
        await click(session, 1, 1);
        await session.closeTab(tabIds[1] ?? "");
        died[1] = Date.now();
        await session.switchTab(tabIds[2] ?? "");
        await click(session, 2, 1);
        await new Promise((r) => setTimeout(r, 1_500));
        const inProgress = await session.exportRecordingVideo(join(out, "x.mp4")).catch((e: unknown) => e);
        expect((inProgress as { code?: string }).code).toBe("recording_in_progress");
        const manifest = await session.stopRecording();
        died[0] = died[2] = Date.now();

        expect(new Set(manifest.frames.map((f) => f.tabId))).toEqual(new Set(tabIds));
        expect(manifest.frames.every((f) => f.filePath === "")).toBe(true);
        const unknown = await session
          .exportRecordingVideo(join(out, "x.mp4"), { tabId: "F00D" })
          .catch((e) => e);
        expect((unknown as { code?: string }).code).toBe("recording_tab_not_found");

        await verifyVideos(session, out, manifest, started.startedAtMs, tabIds, born, died, clicks);
        await session.close();
      } finally {
        await browser.close();
      }
    },
    120_000,
  );

  test.skipIf(!hasFfmpeg)(
    "CLI browse recording and HTTP status guards",
    async () => {
      const runtimeDir = mkdtempSync(join(workDir, "cli-"));
      const keyFile = join(workDir, "api.key");
      const env = cleanEnv({ BELLJAR_RUNTIME_DIR: runtimeDir, HOME: join(workDir, "home") });
      const cli = browseCli(env);
      const opened = await cli([
        "open",
        `${origin}/tab/0`,
        "--endpoint",
        daemon.origin,
        "--api-key-file",
        keyFile,
        "--allow",
        origin,
      ]);
      expect(opened.status, JSON.stringify(opened.json)).toBe(0);
      const cursor = JSON.parse(readFileSync(join(runtimeDir, "sessions", "rec.json"), "utf8")) as {
        handle: string;
      };
      const bearer = readFileSync(join(runtimeDir, "sessions", "rec.bearer"), "utf8").trim();
      const base = `${daemon.origin}/v1/leases/${encodeURIComponent(cursor.handle)}/live/recording`;
      const guard = async (query = "") => {
        const res = await fetch(`${base}/export${query}`, { headers: { authorization: `Bearer ${bearer}` } });
        const body = (await res.json()) as { error: { reason: string } };
        return [res.status, body.error.reason];
      };

      expect(await guard()).toEqual([422, "recording_not_enabled"]);
      expect((await cli(["recording", "start"])).status).toBe(0);
      expect((await cli(["tabs", "new", `${origin}/tab/1`])).status).toBe(0);
      expect((await cli(["click", "#go"])).status).toBe(0);
      expect(await guard()).toEqual([409, "recording_in_progress"]);
      const busy = await cli(["recording", "export"]);
      expect([busy.status, busy.json.code]).toEqual([1, "recording_in_progress"]);
      await new Promise((r) => setTimeout(r, 1_000));
      const stopped = await cli(["recording", "stop"]);
      expect(stopped.status).toBe(0);
      const tabs = (stopped.json.recording as Contracts.RecordingManifest).tabs ?? [];
      expect(tabs).toHaveLength(2);
      expect(await guard("?tab=F00DF00D")).toEqual([404, "recording_tab_not_found"]);

      for (const tab of tabs) {
        const out = join(workDir, `cli-${tab.tabId}.mp4`);
        const exported = await cli(["recording", "export", "--tab", tab.tabId, "--out", out]);
        expect(exported.status, exported.stderr).toBe(0);
        const info = inspect(out);
        expect([info.codec, info.pixFmt, info.decodeErrors]).toEqual(["h264", "yuv420p", ""]);
        expect(Math.abs(info.durationMs - ((tab.endOffsetMs ?? 0) - tab.firstOffsetMs))).toBeLessThan(1_000);
      }
      expect((await cli(["recording", "status"])).status).toBe(0);
      const closed = await cli(["close", "--api-key-file", keyFile]);
      expect(closed.status, JSON.stringify(closed.json)).toBe(0);
    },
    120_000,
  );
});
