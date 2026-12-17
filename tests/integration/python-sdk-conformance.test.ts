// SPDX-License-Identifier: Apache-2.0
// Slice 03b conformance: builds the Python wheel, pip-installs it into a fresh venv outside the checkout,
// and verifies snapshot/watch parity against the built TS SDK across local, daemon, and routed tiers
// on the same /form and /changed fixtures as I03a.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CATALOG_VERSION } from "@belljar/contracts";
import { startDaemon } from "@belljar/daemon";
import { createFleetRouterServer } from "@belljar/fleet";
import type { BelljarBrowser } from "@belljar/sdk";
import { type BinaryTarget, buildBelljarBinary } from "../../scripts/build-binary.ts";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const PY_SDK_DIR = join(REPO_ROOT, "sdks/python");
const BUILT_SDK_PATH = join(REPO_ROOT, "packages/sdk/dist/index.js");

function currentBinaryTarget(): BinaryTarget {
  if (process.platform === "darwin" && process.arch === "arm64") return "darwin-arm64";
  if (process.platform === "linux" && process.arch === "arm64") return "linux-arm64";
  if (process.platform === "linux" && process.arch === "x64") return "linux-x64";
  throw new Error(`Unsupported host platform for belljar binary build: ${process.platform}-${process.arch}`);
}

type BuiltSdkModule = typeof import("@belljar/sdk");

function startFixtureServer(): Promise<{ server: Server; origin: string }> {
  return new Promise((resolveReady, reject) => {
    const server = createServer((req, res) => {
      const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      if (path === "/tick") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"ok":true}');
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      if (path === "/form") {
        res.end(`<!doctype html><html><head><title>Small Form</title></head><body>
          <main>
            <h1>Small Form</h1>
            <label for="note">Note</label>
            <input id="note" aria-label="Note" type="text" value="alpha" />
            <button id="inc" onclick="const n=++window.__n; document.getElementById('count').textContent='count=' + n; fetch('/tick?n=' + n);">Increment</button>
            <p id="count">count=0</p>
            <a href="/item/42">Item 42</a>
          </main>
          <script>window.__n = 0;</script>
        </body></html>`);
        return;
      }
      if (path === "/iframe") {
        res.end(`<!doctype html><html><head><title>Held Frame</title></head><body>
          <a href="/frame-link">Frame Link</a>
          <button id="frame-btn">Frame Action</button>
        </body></html>`);
        return;
      }
      if (path === "/changed") {
        res.end(`<!doctype html><html><head><title>Held Changed Page</title></head><body>
          <main>
            <h1>Held Changed Page</h1>
            <p id="status">rev=0</p>
            <button id="mutate" onclick="const s=document.getElementById('status'); s.textContent='rev=' + (++window.__rev);">Mutate</button>
            <a href="/catalog/alpha">Catalog Alpha</a>
            <a href="/catalog/beta">Catalog Beta</a>
            <iframe title="Held Frame" src="/iframe" width="240" height="80"></iframe>
          </main>
          <script>window.__rev = 0;</script>
        </body></html>`);
        return;
      }
      res.end("<!doctype html><html><body>ok</body></html>");
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolveReady({ server, origin: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function normalizeTree(tree: string): string {
  return tree
    .split("\n")
    .map((line) => line.replace(/@[ew]\d+/g, "@REF"))
    .join("\n")
    .trim();
}

function extractHrefs(tree: string): string[] {
  return [...tree.matchAll(/href=([^\s\]]+)/g)].map((m) => m[1] ?? "").sort();
}

function runChecked(
  cmd: string,
  args: string[],
  opts: { cwd: string; env?: Record<string, string>; timeoutMs?: number },
): string {
  const res = spawnSync(cmd, args, {
    cwd: opts.cwd,
    env: opts.env ?? process.env,
    encoding: "utf8",
    timeout: opts.timeoutMs ?? 120_000,
  });
  if (res.status !== 0) {
    throw new Error(`Command failed (${res.status}): ${cmd} ${args.join(" ")}\n${res.stdout}\n${res.stderr}`);
  }
  return res.stdout;
}

function runCheckedAsync(
  cmd: string,
  args: string[],
  opts: { cwd: string; env?: Record<string, string>; timeoutMs?: number },
): Promise<string> {
  return new Promise((resolveDone, rejectDone) => {
    const proc = spawn(cmd, args, {
      cwd: opts.cwd,
      env: opts.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    proc.stdout.setEncoding("utf8");
    proc.stderr.setEncoding("utf8");
    proc.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    proc.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => {
      proc.kill("SIGKILL");
      rejectDone(new Error(`Command timed out: ${cmd} ${args.join(" ")}\n${stdout}\n${stderr}`));
    }, opts.timeoutMs ?? 120_000);
    proc.once("exit", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        rejectDone(new Error(`Command failed (${code}): ${cmd} ${args.join(" ")}\n${stdout}\n${stderr}`));
      } else {
        resolveDone(stdout);
      }
    });
  });
}

describe("I01 Python SDK conformance (slice 03b): installed wheel vs TS SDK across local, daemon, routed", () => {
  let workDir: string;
  let installedBin: string;
  let pinnedBinarySha256 = "";
  let venvPython: string;
  let builtSdk: BuiltSdkModule;
  let fixture: { server: Server; origin: string };
  let daemon1: ReturnType<typeof startDaemon>;
  let daemon2: ReturnType<typeof startDaemon>;
  let router: ReturnType<typeof createFleetRouterServer>;
  let daemonKey = "";
  let routerKey = "";

  beforeAll(async () => {
    workDir = mkdtempSync(join(tmpdir(), "belljar-i03b-"));
    const binDir = join(workDir, "bin");
    mkdirSync(binDir, { recursive: true });
    installedBin = join(binDir, "belljar");
    const envBin = process.env.BELLJAR_CONFORMANCE_BIN?.trim();
    if (envBin) {
      if (!existsSync(envBin)) throw new Error(`BELLJAR_CONFORMANCE_BIN not found: ${envBin}`);
      copyFileSync(envBin, installedBin);
      pinnedBinarySha256 = createHash("sha256").update(readFileSync(installedBin)).digest("hex");
    } else {
      const built = await buildBelljarBinary(currentBinaryTarget(), join(workDir, "built-bin"), {
        gzip: false,
      });
      copyFileSync(built.path, installedBin);
      pinnedBinarySha256 = built.sha256;
    }
    chmodSync(installedBin, 0o755);

    const pySrcCopy = join(workDir, "py-src");
    cpSync(PY_SDK_DIR, pySrcCopy, {
      recursive: true,
      filter: (p) =>
        !p.includes("/__pycache__") &&
        !p.includes("/.venv") &&
        !p.includes("/build") &&
        !p.includes("/dist") &&
        !p.includes(".egg-info"),
    });
    const distDir = join(workDir, "dist");
    runChecked(
      "python3",
      [
        "-B",
        "-m",
        "pip",
        "wheel",
        "--no-build-isolation",
        "--no-deps",
        "--quiet",
        "--wheel-dir",
        distDir,
        pySrcCopy,
      ],
      { cwd: workDir },
    );
    const wheels = readdirSync(distDir).filter((f) => f.endsWith(".whl"));
    if (wheels.length !== 1) throw new Error(`Expected 1 wheel in ${distDir}, found ${wheels.join(", ")}`);
    const wheelPath = join(distDir, wheels[0] as string);

    const venvDir = join(workDir, "venv");
    runChecked("python3", ["-m", "venv", venvDir], { cwd: workDir });
    venvPython = join(venvDir, "bin/python");
    const venvPip = join(venvDir, "bin/pip");
    runChecked(venvPip, ["install", "--no-deps", "--no-index", "--quiet", wheelPath], { cwd: workDir });

    builtSdk = (await import(BUILT_SDK_PATH)) as BuiltSdkModule;
    fixture = await startFixtureServer();

    daemonKey = "bj_i03b_daemon_key_1234567890";
    const capKey = "bj_i03b_cap_key_1234567890";
    routerKey = "bj_i03b_router_key_1234567890";
    writeFileSync(join(workDir, "daemon.key"), `${daemonKey}\n`, { mode: 0o600 });

    const apiKeys = [
      { keyId: "d-key", key: daemonKey, principalId: "i03b-tenant", allowAnyLoopback: true },
      { keyId: "r-key", key: routerKey, principalId: "i03b-tenant", allowAnyLoopback: true },
    ];
    daemon1 = startDaemon({
      nodeId: "i03b-node-1",
      hostname: "127.0.0.1",
      port: 0,
      journalDbPath: join(workDir, "d1.sqlite"),
      localProviderOptions: { warmPoolSize: 0, maxConcurrent: 4 },
      apiKeys,
      capacityReaderKeys: [capKey],
    });
    daemon2 = startDaemon({
      nodeId: "i03b-node-2",
      hostname: "127.0.0.1",
      port: 0,
      journalDbPath: join(workDir, "d2.sqlite"),
      localProviderOptions: { warmPoolSize: 0, maxConcurrent: 4 },
      apiKeys,
      capacityReaderKeys: [capKey],
    });
    router = createFleetRouterServer({
      hostname: "127.0.0.1",
      port: 0,
      intentsDbPath: ":memory:",
      pollIntervalMs: 1_000,
      keyring: {
        activeKid: "rk1",
        keys: { rk1: createHash("sha256").update("i03b-route-secret").digest("hex") },
      },
      authTokens: [{ key: routerKey, principalId: "i03b-tenant" }],
      nodes: [
        { nodeId: "i03b-node-1", origin: daemon1.origin, capacityKey: capKey },
        { nodeId: "i03b-node-2", origin: daemon2.origin, capacityKey: capKey },
      ],
    });
    await router.router.pool.pollAllNow();
  }, 120_000);

  afterAll(async () => {
    await router?.close().catch(() => undefined);
    await daemon1?.close().catch(() => undefined);
    await daemon2?.close().catch(() => undefined);
    fixture?.server.close();
    if (workDir) rmSync(workDir, { recursive: true, force: true });
  }, 30_000);

  test("installed Python package matches TS SDK on /form and /changed across local, daemon, and routed", async () => {
    const captureTs = async (
      browser: BelljarBrowser,
      pagePath: string,
      buttonLabel: string,
      expectedAfter: string,
    ) => {
      const session = await browser.open({ allow: [fixture.origin], ttlMs: 60_000 });
      try {
        await session.goto(`${fixture.origin}${pagePath}`);
        const snap = await session.snapshot({ includeProvenance: true });
        const w0 = await session.watchPoll({ after: 0, waitMs: 0 });
        const btnRef = Object.values(snap.nodes).find((n) => n.name === buttonLabel)?.ref;
        expect(btnRef).toBeDefined();
        await session.act({ op: "click", target: btnRef as string });
        const w1 = await session.watchPoll({
          after: w0.cursor,
          waitMs: 1_500,
          pollIntervalMs: 25,
          debounceMs: 0,
        });
        const watchDiff = w1.events.map((e) => (e.kind === "diff" ? e.diff : "")).join("\n");
        expect(watchDiff).toContain(expectedAfter);
        return { tree: snap.tree, watchDiff };
      } finally {
        await session.close();
      }
    };

    const tsLocal = builtSdk.createBrowser({ warmPoolSize: 0, maxConcurrent: 2 });
    const tsForm = await captureTs(tsLocal, "/form", "Increment", "count=1");
    const tsChanged = await captureTs(tsLocal, "/changed", "Mutate", "rev=1");
    await tsLocal.close();

    const pyHome = mkdtempSync(join(workDir, "py-home-"));
    const cleanEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v === undefined || /^(http|https|all)_proxy$/i.test(k) || k === "PYTHONPATH") continue;
      cleanEnv[k] = v;
    }
    cleanEnv.HOME = pyHome;
    cleanEnv.CODEX_HOME = join(pyHome, ".codex");
    cleanEnv.CLAUDE_CONFIG_DIR = join(pyHome, ".claude");
    cleanEnv.PATH = `${join(workDir, "bin")}:${cleanEnv.PATH ?? "/usr/bin:/bin"}`;
    cleanEnv.NO_PROXY = "127.0.0.1,localhost";
    cleanEnv.no_proxy = "127.0.0.1,localhost";
    cleanEnv.PYTHONDONTWRITEBYTECODE = "1";

    const verifyScript = join(workDir, "verify_installed.py");
    copyFileSync(join(PY_SDK_DIR, "tests/verify_installed.py"), verifyScript);

    await router.router.pool.pollAllNow();
    const stdout = await runCheckedAsync(
      venvPython,
      [
        "-I",
        verifyScript,
        "--repo-root",
        REPO_ROOT,
        "--fixture-origin",
        fixture.origin,
        "--daemon-origin",
        daemon1.origin,
        "--daemon-key",
        daemonKey,
        "--router-origin",
        router.origin,
        "--router-key",
        routerKey,
        "--runtime-dir",
        join(pyHome, "rt"),
        "--binary-path",
        installedBin,
        "--expected-binary-sha256",
        pinnedBinarySha256,
      ],
      { cwd: pyHome, env: cleanEnv, timeoutMs: 180_000 },
    );

    const report = JSON.parse(stdout) as {
      importedFrom: string;
      catalogVersion: string;
      pinnedBinaryPath: string;
      pinnedBinarySha256: string;
      localDaemonPidStopped: number | null;
      sharedDaemon: {
        bHealthyAfterAClose: boolean;
        pidAliveAfterAClose: boolean;
        stoppedByCli: boolean;
        pidAliveAfterStop: boolean;
        concurrentRuns401: number;
        concurrentRunsErr: number;
        concurrentOrphans: number;
        reuseDecoyAlive: boolean;
        reuseStaleRemoved: boolean;
        reuseStopped: boolean;
      };
      stateGrowth: {
        count: number;
        firstBytes: number;
        lastBytes: number;
        growthPct: number;
        sawStateKey: boolean;
      };
      tiers: Record<
        string,
        {
          form: { tree: string; watchDiff: string; provenance?: { linkCount: number } };
          changed: { tree: string; watchDiff: string; provenance?: { linkCount: number } };
          negotiation?: {
            version: { version: string; minClient: string };
            v10SnapshotOk: boolean;
            v10WatchOk: boolean;
            unsupportedStatuses: Record<string, number>;
            v11FieldUnderV10Status: number;
            unknownFieldStatus: number;
          };
        }
      >;
    };

    expect(report.importedFrom.startsWith(realpathSync(join(workDir, "venv")))).toBe(true);
    expect(report.catalogVersion).toBe(CATALOG_VERSION);
    expect(report.pinnedBinaryPath).toBe(realpathSync(installedBin));
    expect(report.pinnedBinarySha256).toBe(pinnedBinarySha256);
    expect(report.localDaemonPidStopped).toBeGreaterThan(0);

    expect(report.sharedDaemon.bHealthyAfterAClose).toBe(true);
    expect(report.sharedDaemon.pidAliveAfterAClose).toBe(true);
    expect(report.sharedDaemon.stoppedByCli).toBe(true);
    expect(report.sharedDaemon.pidAliveAfterStop).toBe(false);
    expect(report.sharedDaemon.concurrentRuns401).toBe(0);
    expect(report.sharedDaemon.concurrentRunsErr).toBe(0);
    expect(report.sharedDaemon.concurrentOrphans).toBe(0);
    expect(report.sharedDaemon.reuseDecoyAlive).toBe(true);
    expect(report.sharedDaemon.reuseStaleRemoved).toBe(true);
    expect(report.sharedDaemon.reuseStopped).toBe(false);

    expect(report.stateGrowth.count).toBe(40);
    expect(report.stateGrowth.sawStateKey).toBe(false);
    expect(report.stateGrowth.growthPct).toBeLessThanOrEqual(5);

    for (const tier of ["local", "daemon", "routed"]) {
      const t = report.tiers[tier];
      expect(t).toBeDefined();
      expect(normalizeTree(t!.form.tree)).toBe(normalizeTree(tsForm.tree));
      expect(extractHrefs(t!.form.tree)).toEqual(["/item/42"]);
      expect(t!.form.provenance?.linkCount).toBeGreaterThanOrEqual(1);
      expect(t!.form.watchDiff).toContain("count=1");

      expect(normalizeTree(t!.changed.tree)).toBe(normalizeTree(tsChanged.tree));
      expect(extractHrefs(t!.changed.tree)).toEqual(["/catalog/alpha", "/catalog/beta", "/frame-link"]);
      expect(t!.changed.provenance?.linkCount).toBeGreaterThanOrEqual(3);
      expect(t!.changed.watchDiff).toContain("rev=1");

      if (tier === "daemon" || tier === "routed") {
        expect(t!.negotiation).toBeDefined();
        expect(t!.negotiation!.version.version).toBe(CATALOG_VERSION);
        expect(t!.negotiation!.version.minClient).toBe("1.0");
        expect(t!.negotiation!.v10SnapshotOk).toBe(true);
        expect(t!.negotiation!.v10WatchOk).toBe(true);
        expect(t!.negotiation!.unsupportedStatuses).toEqual({ "0.9": 426, "1.2": 426, "2.0": 426, "": 426 });
        expect(t!.negotiation!.v11FieldUnderV10Status).toBe(400);
        expect(t!.negotiation!.unknownFieldStatus).toBe(400);
      }
    }
  }, 180_000);
});
