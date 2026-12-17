// SPDX-License-Identifier: Apache-2.0
// Slice 03c conformance: packages sdks/go into a local file:// GOPROXY module zip, runs `go get`
// in a fresh consumer module outside the checkout with an isolated GOMODCACHE, and verifies
// snapshot/watch parity against the built TS SDK across local, daemon, and routed tiers
// on the same /form and /changed fixtures as I03a and I03b.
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
const GO_SDK_DIR = join(REPO_ROOT, "sdks/go");
const GO_MODULE_PATH = "github.com/kaanarici/belljar/sdks/go";
const GO_MODULE_VERSION = "v0.1.0";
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

function buildLocalGoProxy(workDir: string): string {
  const proxyDir = join(workDir, "goproxy");
  const verDir = join(proxyDir, GO_MODULE_PATH, "@v");
  mkdirSync(verDir, { recursive: true });

  const stageRoot = join(workDir, "zip-stage");
  const stageMod = join(stageRoot, `${GO_MODULE_PATH}@${GO_MODULE_VERSION}`);
  mkdirSync(stageMod, { recursive: true });
  cpSync(GO_SDK_DIR, stageMod, {
    recursive: true,
    filter: (p) => !p.includes("/testdata") && !p.includes("/.git") && !p.endsWith(".test"),
  });

  const zipPath = join(verDir, `${GO_MODULE_VERSION}.zip`);
  runChecked("zip", ["-rq", zipPath, `${GO_MODULE_PATH}@${GO_MODULE_VERSION}`], { cwd: stageRoot });
  copyFileSync(join(GO_SDK_DIR, "go.mod"), join(verDir, `${GO_MODULE_VERSION}.mod`));
  writeFileSync(
    join(verDir, `${GO_MODULE_VERSION}.info`),
    `${JSON.stringify({ Version: GO_MODULE_VERSION, Time: "2026-12-17T00:00:00Z" })}\n`,
    "utf8",
  );
  writeFileSync(join(verDir, "list"), `${GO_MODULE_VERSION}\n`, "utf8");
  return proxyDir;
}

describe("I01 Go SDK conformance (slice 03c): installed module vs TS SDK across local, daemon, routed", () => {
  let workDir: string;
  let installedBin: string;
  let pinnedBinarySha256 = "";
  let consumerBin: string;
  let resolvedModDir: string;
  let goModCache: string;
  let builtSdk: BuiltSdkModule;
  let fixture: { server: Server; origin: string };
  let daemon1: ReturnType<typeof startDaemon>;
  let daemon2: ReturnType<typeof startDaemon>;
  let router: ReturnType<typeof createFleetRouterServer>;
  let daemonKey = "";
  let routerKey = "";

  beforeAll(async () => {
    workDir = mkdtempSync(join(tmpdir(), "belljar-i03c-"));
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

    const proxyDir = buildLocalGoProxy(workDir);
    goModCache = join(workDir, "gomodcache");
    const goCache = join(workDir, "gocache");
    const consumerDir = join(workDir, "consumer");
    mkdirSync(consumerDir, { recursive: true });

    const verifySrc = readFileSync(join(GO_SDK_DIR, "testdata/verify_installed.go"), "utf8").replace(
      /^\/\/go:build ignore\n\n?/,
      "",
    );
    writeFileSync(join(consumerDir, "main.go"), verifySrc, "utf8");

    const goEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v === undefined || /^(http|https|all)_proxy$/i.test(k)) continue;
      goEnv[k] = v;
    }
    goEnv.GOPROXY = `file://${proxyDir}`;
    goEnv.GOSUMDB = "off";
    goEnv.GOMODCACHE = goModCache;
    goEnv.GOCACHE = goCache;
    goEnv.GOTOOLCHAIN = "local";

    runChecked("go", ["mod", "init", "belljar-consumer"], { cwd: consumerDir, env: goEnv });
    runChecked("go", ["get", `${GO_MODULE_PATH}@${GO_MODULE_VERSION}`], { cwd: consumerDir, env: goEnv });
    resolvedModDir = runChecked("go", ["list", "-m", "-f", "{{.Dir}}", GO_MODULE_PATH], {
      cwd: consumerDir,
      env: goEnv,
    }).trim();
    consumerBin = join(workDir, "belljar-go-consumer");
    runChecked("go", ["build", "-o", consumerBin, "."], { cwd: consumerDir, env: goEnv });

    builtSdk = (await import(BUILT_SDK_PATH)) as BuiltSdkModule;
    fixture = await startFixtureServer();

    daemonKey = "bj_i03c_daemon_key_1234567890";
    const capKey = "bj_i03c_cap_key_1234567890";
    routerKey = "bj_i03c_router_key_1234567890";

    const apiKeys = [
      { keyId: "d-key", key: daemonKey, principalId: "i03c-tenant", allowAnyLoopback: true },
      { keyId: "r-key", key: routerKey, principalId: "i03c-tenant", allowAnyLoopback: true },
    ];
    daemon1 = startDaemon({
      nodeId: "i03c-node-1",
      hostname: "127.0.0.1",
      port: 0,
      journalDbPath: join(workDir, "d1.sqlite"),
      localProviderOptions: { warmPoolSize: 0, maxConcurrent: 4 },
      apiKeys,
      capacityReaderKeys: [capKey],
    });
    daemon2 = startDaemon({
      nodeId: "i03c-node-2",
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
        keys: { rk1: createHash("sha256").update("i03c-route-secret").digest("hex") },
      },
      authTokens: [{ key: routerKey, principalId: "i03c-tenant" }],
      nodes: [
        { nodeId: "i03c-node-1", origin: daemon1.origin, capacityKey: capKey },
        { nodeId: "i03c-node-2", origin: daemon2.origin, capacityKey: capKey },
      ],
    });
    await router.router.pool.pollAllNow();
  }, 120_000);

  afterAll(async () => {
    await router?.close().catch(() => undefined);
    await daemon1?.close().catch(() => undefined);
    await daemon2?.close().catch(() => undefined);
    fixture?.server.close();
    if (workDir) {
      if (goModCache && existsSync(goModCache)) {
        spawnSync("chmod", ["-R", "u+w", goModCache]);
      }
      rmSync(workDir, { recursive: true, force: true });
    }
  }, 30_000);

  test("installed Go module matches TS SDK on /form and /changed across local, daemon, and routed", async () => {
    expect(realpathSync(resolvedModDir).startsWith(realpathSync(goModCache))).toBe(true);
    expect(realpathSync(resolvedModDir).startsWith(realpathSync(REPO_ROOT))).toBe(false);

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

    const goHome = mkdtempSync(join(workDir, "go-home-"));
    const cleanEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v === undefined || /^(http|https|all)_proxy$/i.test(k)) continue;
      cleanEnv[k] = v;
    }
    cleanEnv.HOME = goHome;
    cleanEnv.CODEX_HOME = join(goHome, ".codex");
    cleanEnv.CLAUDE_CONFIG_DIR = join(goHome, ".claude");
    cleanEnv.PATH = `${join(workDir, "bin")}:${cleanEnv.PATH ?? "/usr/bin:/bin"}`;
    cleanEnv.NO_PROXY = "127.0.0.1,localhost";
    cleanEnv.no_proxy = "127.0.0.1,localhost";

    await router.router.pool.pollAllNow();
    const stdout = await runCheckedAsync(
      consumerBin,
      [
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
        join(goHome, "rt"),
        "--binary-path",
        installedBin,
        "--expected-binary-sha256",
        pinnedBinarySha256,
      ],
      { cwd: goHome, env: cleanEnv, timeoutMs: 180_000 },
    );

    const report = JSON.parse(stdout) as {
      moduleVersion: string;
      catalogVersion: string;
      pinnedBinaryPath: string;
      pinnedBinarySha256: string;
      localDaemonPidStopped: number;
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

    expect(report.moduleVersion).toBe(GO_MODULE_VERSION);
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
