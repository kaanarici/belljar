// SPDX-License-Identifier: Apache-2.0
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type ChildProcess, execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import type net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createFleetRouterServer } from "@belljar/fleet";
import { createBrowser } from "@belljar/sdk";

const API_KEY = "belljar_sk_fleet_rec_meter_key_0123456789";
const CAP_KEY = "belljar_cap_fleet_rec_meter_9876543210abcd";
const PROXY_VARS = ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "ALL_PROXY", "all_proxy"];
const hasFfmpeg =
  spawnSync("ffprobe", ["-version"]).status === 0 && spawnSync("ffmpeg", ["-version"]).status === 0;

function cleanEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  for (const key of PROXY_VARS) delete env[key];
  return env;
}

async function spawnDaemonNode(workDir: string): Promise<{ origin: string; stop(): Promise<void> }> {
  const keyFile = join(workDir, "api.key");
  const capFile = join(workDir, "cap.key");
  const locatorFile = join(workDir, "locator.json");
  writeFileSync(keyFile, `${API_KEY}\n`, { mode: 0o600 });
  writeFileSync(capFile, `${CAP_KEY}\n`, { mode: 0o600 });
  mkdirSync(join(workDir, "home"), { recursive: true });

  const proc: ChildProcess = spawn(
    process.execPath,
    [
      resolve(import.meta.dir, "../../packages/daemon/src/main.ts"),
      "--node-id",
      "fleet-rec-meter-node",
      "--host",
      "127.0.0.1",
      "--port",
      "0",
      "--backend",
      "local",
      "--max-concurrent",
      "2",
      "--warm-pool",
      "0",
      "--allow-loopback-egress",
      "--api-key-file",
      keyFile,
      "--capacity-key-file",
      capFile,
      "--locator-file",
      locatorFile,
      "--journal-db",
      join(workDir, "journal.sqlite"),
    ],
    {
      stdio: ["ignore", "ignore", "pipe"],
      env: cleanEnv({ HOME: join(workDir, "home") }),
    },
  );
  let stderr = "";
  proc.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const exited = new Promise<void>((resolveExit) => {
    proc.once("exit", () => resolveExit());
  });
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
      const parsed = JSON.parse(readFileSync(locatorFile, "utf8")) as { url?: string };
      if (parsed.url && (await fetch(`${parsed.url}/v1/health`)).ok) {
        return { origin: parsed.url, stop };
      }
    } catch {
      if (proc.exitCode !== null) break;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  await stop();
  throw new Error(`daemon failed to start: ${stderr}`);
}

function probeVideoCodec(path: string): string {
  const out = execFileSync(
    "ffprobe",
    ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=codec_name", "-of", "json", path],
    { encoding: "utf8" },
  );
  const parsed = JSON.parse(out) as { streams?: Array<{ codec_name?: string }> };
  return parsed.streams?.[0]?.codec_name ?? "";
}

describe("FleetRouter + real daemon: live egressMeteringStats and end-to-end recording", () => {
  let fixture: http.Server;
  let fixtureOrigin = "";
  let workDir = "";
  let daemon: { origin: string; stop(): Promise<void> };
  let routerServer: ReturnType<typeof createFleetRouterServer>;

  beforeAll(async () => {
    workDir = mkdtempSync(join(tmpdir(), "belljar-fleet-rec-meter-"));
    const payload = "A".repeat(4_096);
    fixture = http.createServer((req, res) => {
      if (req.url === "/api/data") {
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
        res.end(JSON.stringify({ ok: true, payload }));
        return;
      }
      const bg = req.url === "/page-2" ? "#00aa66" : "#ffffff";
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(`<!doctype html><html><head><title>Fleet Metering Fixture</title></head>
        <body style="margin:0;background:${bg}">
          <h1 id="title">${req.url ?? "/"}</h1>
          <button id="paint" type="button" style="width:240px;height:80px">Paint &amp; Fetch</button>
          <pre id="out"></pre>
          <script>
            document.getElementById("paint").addEventListener("click", async () => {
              document.body.style.background = "#ff5500";
              const r = await fetch("/api/data");
              const j = await r.json();
              document.getElementById("out").textContent = String(j.payload.length);
            });
          </script>
        </body></html>`);
    });
    fixture.listen(0, "127.0.0.1");
    await once(fixture, "listening");
    fixtureOrigin = `http://127.0.0.1:${(fixture.address() as net.AddressInfo).port}`;

    daemon = await spawnDaemonNode(workDir);
    routerServer = createFleetRouterServer({
      nodes: [{ nodeId: "fleet-rec-meter-node", origin: daemon.origin, capacityKey: CAP_KEY }],
      keyring: { activeKid: "rk1", keys: { rk1: "fleet-rec-meter-hmac-signing-secret-material-v1" } },
      intentsDbPath: ":memory:",
      authTokens: [{ key: API_KEY, tenantId: "fleet-rec-meter", keyId: "default" }],
      pollIntervalMs: 60_000,
    });
    await routerServer.router.pool.pollAllNow();
  }, 30_000);

  afterAll(async () => {
    await routerServer?.close();
    await daemon?.stop();
    await new Promise<void>((r) => fixture?.close(() => r()));
    if (workDir) rmSync(workDir, { recursive: true, force: true });
  }, 30_000);

  test("remote session through FleetRouter reports live egressMeteringStats and exports recording video", async () => {
    const browser = createBrowser({ endpoint: routerServer.origin, apiKey: API_KEY });
    try {
      const session = await browser.open({ allow: [fixtureOrigin], ttlMs: 90_000 });
      try {
        await session.goto(`${fixtureOrigin}/page-1`);
        const firstStats = session.egressMeteringStats();
        expect(firstStats).not.toBeNull();
        expect(firstStats?.totalBilledBytes).toBeGreaterThan(0);
        expect(firstStats?.ingressBytes).toBeGreaterThan(0);
        expect(firstStats?.bytesByResourceType.document).toBeGreaterThan(0);

        const started = await session.startRecording({ maxFrames: 500, maxBytes: 32 * 1024 * 1024 });
        expect(started.recordingId.length).toBeGreaterThan(0);
        expect(started.stoppedAtMs).toBeUndefined();

        await session.goto(`${fixtureOrigin}/page-2`);
        await session.act({ op: "click", target: "#paint" });
        await new Promise((r) => setTimeout(r, 350));

        const secondStats = session.egressMeteringStats();
        expect(secondStats).not.toBeNull();
        expect(secondStats?.totalBilledBytes ?? 0).toBeGreaterThan(firstStats?.totalBilledBytes ?? 0);
        expect(session.receipts().length).toBeGreaterThanOrEqual(2);

        const liveStatus = await session.recordingStatus();
        expect(liveStatus.recordingId).toBe(started.recordingId);
        expect(liveStatus.stoppedAtMs).toBeUndefined();

        const stopped = await session.stopRecording();
        expect(stopped.stoppedAtMs).toBeNumber();
        expect(stopped.frames.length).toBeGreaterThan(0);

        if (hasFfmpeg) {
          const mp4Path = join(workDir, "fleet-routed-recording.mp4");
          const exported = await session.exportRecordingVideo(mp4Path);
          expect(exported.codec).toBe("h264");
          expect(exported.bytes).toBeGreaterThan(0);
          expect(exported.frameCount).toBeGreaterThan(0);
          expect(statSync(exported.path).size).toBe(exported.bytes);
          expect(probeVideoCodec(exported.path)).toBe("h264");
        }
      } finally {
        await session.close();
      }
    } finally {
      await browser.close();
    }
  }, 60_000);
});
