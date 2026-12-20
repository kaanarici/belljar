import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import type net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseDaemonCliArgs } from "@belljar/daemon";
import { isProcessAlive } from "@belljar/engine";
import type { LiveWebDiagnosticReport, RunLiveWebDiagnosticOptions } from "@belljar/evals";
import { runRouterMain } from "@belljar/fleet";
import { runCli } from "../src/cli.ts";

function makeStubLiveReport(includeFlows: boolean): LiveWebDiagnosticReport {
  const emptyCounts = {
    usable_content: 0,
    challenge_gated: 0,
    http_429_rate_limit: 0,
    http_403_block: 0,
    http_error: 0,
    empty_hydration: 0,
    error: 0,
  };
  return {
    generatedAt: "2026-12-09T00:00:00.000Z",
    fixtureScope: "public-live-web",
    cohort: "direct",
    egressLabel: "direct",
    hostPlatform: process.platform,
    hostOsRelease: "0.0.0",
    hostArch: process.arch,
    engineVersion: "test",
    engineDigest: "sha256:0",
    tlsReality: { ok: true },
    sitesTested: 0,
    classificationCounts: {
      unstripped: { ...emptyCounts },
      stripped: { ...emptyCounts },
    },
    assetStripSavings: {
      pairedSites: 0,
      usablePairs: 0,
      firstAttempt: {
        unstripped: { usable: 0, visits: 0, missing: 0, attempts: 0 },
        stripped: { usable: 0, visits: 0, missing: 0, attempts: 0 },
      },
      unpairedSites: 0,
      usableUnstripped: 0,
      usableStripped: 0,
      observedUsableRate: { unstripped: 0, stripped: 0 },
      medianBilledBytesUnstripped: 0,
      medianBilledBytesStripped: 0,
      meanBilledBytesUnstripped: 0,
      meanBilledBytesStripped: 0,
      savedBytesPerTaskMean: 0,
      byteSavingsPct: null,
    },
    attempts: [],
    ...(includeFlows
      ? {
          flows: {
            total: 1,
            passed: 1,
            challengeGated: 0,
            rateLimited: 0,
            httpBlocked: 0,
            failed: 0,
            flows: [],
          },
        }
      : {}),
    leakedPids: [],
  };
}

describe("CLI bench-live flag wiring", () => {
  test("forwards --flows, --sites, --cohort, and --no-strip-compare accurately to runLiveWebDiagnostic", async () => {
    const received: RunLiveWebDiagnosticOptions[] = [];
    const stubRunner = async (opts: RunLiveWebDiagnosticOptions = {}): Promise<LiveWebDiagnosticReport> => {
      received.push(opts);
      return makeStubLiveReport(Boolean(opts.includeFlows));
    };

    const codeWithFlows = await runCli(
      ["bench-live", "--cohort", "direct", "--sites", "2", "--flows", "--no-strip-compare", "--json"],
      { runLiveWebDiagnostic: stubRunner },
    );
    expect(codeWithFlows).toBe(0);
    expect(received[0]?.cohort).toBe("direct");
    expect(received[0]?.maxSites).toBe(2);
    expect(received[0]?.includeFlows).toBe(true);
    expect(received[0]?.compareAssetStrip).toBe(false);

    const codeDefault = await runCli(["bench-live", "--cohort", "direct", "--json"], {
      runLiveWebDiagnostic: stubRunner,
    });
    expect(codeDefault).toBe(0);
    expect(received[1]?.includeFlows).toBe(false);
    expect(received[1]?.compareAssetStrip).toBe(true);
  });
});

describe("Stateful CLI browse lifecycle", () => {
  test("browse open -> snapshot -> click -> snapshot --diff -> close auto-starts private daemon and leaks 0 PIDs", async () => {
    const fixtureServer = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(`<!doctype html><html><head><title>CLI Browse Fixture @e1</title></head><body>
        <h1>CLI Browse</h1>
        <input id="note" aria-label="Note" />
        <button id="bump" type="button">Bump Count</button>
        <div id="val">count=0</div>
        <script>
          let n = 0;
          document.getElementById('bump').addEventListener('click', () => {
            n += 1;
            document.getElementById('val').textContent = 'count=' + n;
          });
        </script>
      </body></html>`);
    });
    fixtureServer.listen(0, "127.0.0.1");
    await once(fixtureServer, "listening");
    const origin = `http://127.0.0.1:${(fixtureServer.address() as net.AddressInfo).port}`;

    const runtimeDir = mkdtempSync(join(tmpdir(), "belljar-cli-browse-"));
    const cliEntry = resolve(import.meta.dir, "../src/cli.ts");
    const env = {
      ...process.env,
      BELLJAR_RUNTIME_DIR: runtimeDir,
      BELLJAR_DAEMON_IDLE_MS: "1200",
    };

    const runCmd = (
      args: string[],
      input?: string,
    ): Promise<{ status: number; stdout: string; stderr: string }> =>
      new Promise((resolveCmd, rejectCmd) => {
        const child = spawn(process.execPath, [cliEntry, ...args], {
          env,
          stdio: ["pipe", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (d: Buffer) => {
          stdout += d.toString("utf8");
        });
        child.stderr.on("data", (d: Buffer) => {
          stderr += d.toString("utf8");
        });
        if (input !== undefined) {
          child.stdin.write(input);
        }
        child.stdin.end();
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          rejectCmd(new Error(`CLI command timed out: ${args.join(" ")}`));
        }, 25_000);
        child.once("exit", (code) => {
          clearTimeout(timer);
          resolveCmd({ status: code ?? -1, stdout, stderr });
        });
        child.once("error", (err) => {
          clearTimeout(timer);
          rejectCmd(err);
        });
      });

    let daemonPid = 0;
    try {
      // 1. browse open (auto-starts private loopback daemon with 0700 dir + 0600 locator/key)
      const openOut = await runCmd(["browse", "open", `${origin}/`, "--session", "demo", "--json"]);
      expect(openOut.status, openOut.stderr || openOut.stdout).toBe(0);
      const openJson = JSON.parse(openOut.stdout) as { ok: boolean; leaseId: string };
      expect(openJson.ok).toBe(true);

      const locatorPath = join(runtimeDir, "daemon.json");
      const keyPath = join(runtimeDir, "daemon.key");
      expect(existsSync(locatorPath)).toBe(true);
      expect(existsSync(keyPath)).toBe(true);
      expect(statSync(runtimeDir).mode & 0o777).toBe(0o700);
      expect(statSync(locatorPath).mode & 0o777).toBe(0o600);
      expect(statSync(keyPath).mode & 0o777).toBe(0o600);
      daemonPid = (JSON.parse(readFileSync(locatorPath, "utf8")) as { pid: number }).pid;
      expect(daemonPid).toBeGreaterThan(0);

      // 2. browse snapshot
      const snap1Out = await runCmd(["browse", "snapshot", "--session", "demo", "--json"]);
      expect(snap1Out.status, snap1Out.stderr || snap1Out.stdout).toBe(0);
      const snap1Json = JSON.parse(snap1Out.stdout) as {
        ok: boolean;
        snapshot: {
          diffMode: string;
          tree: string;
          nodes: Record<string, { ref: string; name?: string; role: string }>;
        };
      };
      expect(snap1Json.ok).toBe(true);
      expect(snap1Json.snapshot.diffMode).toBe("full");
      const bumpNode = Object.values(snap1Json.snapshot.nodes).find(
        (n) => n.role === "button" && (n.name ?? "").includes("Bump Count"),
      );
      expect(bumpNode).toBeDefined();

      const controls = await runCmd(["browse", "snapshot", "--interactive", "--session", "demo", "--json"]);
      expect(controls.status, controls.stderr).toBe(0);
      const focused = JSON.parse(controls.stdout).snapshot;
      expect(focused.nodes).toEqual(snap1Json.snapshot.nodes);
      expect(focused.tree).not.toContain("count=0");
      expect(focused.tree).toContain(`button ${bumpNode!.ref} "Bump Count"`);

      const queried = await runCmd([
        "browse",
        "snapshot",
        "--query",
        "Bump Count",
        "--session",
        "demo",
        "--json",
      ]);
      expect(queried.status, queried.stderr).toBe(0);
      const result = JSON.parse(queried.stdout).snapshot;
      expect(result.tree).toContain("Fixture @e1");
      expect(result.tree).not.toContain("Note");
      expect(Object.keys(result.nodes)).toEqual([bumpNode!.ref]);

      // 3. browse fill --stdin (must never echo secret value!)
      const secretVal = "TOP_SECRET_STDIN_VALUE_XYZ";
      const fillOut = await runCmd(
        ["browse", "fill", "#note", "--stdin", "--session", "demo", "--json"],
        `${secretVal}\n`,
      );
      expect(fillOut.status, fillOut.stderr || fillOut.stdout).toBe(0);
      expect(fillOut.stdout).not.toContain(secretVal);
      expect(fillOut.stderr).not.toContain(secretVal);

      // 4. browse click <ref>
      const clickOut = await runCmd(["browse", "click", bumpNode!.ref, "--session", "demo", "--json"]);
      expect(clickOut.status, clickOut.stderr || clickOut.stdout).toBe(0);

      // 5. browse snapshot --diff
      const snap2Out = await runCmd(["browse", "snapshot", "--diff", "--session", "demo", "--json"]);
      expect(snap2Out.status, snap2Out.stderr || snap2Out.stdout).toBe(0);
      const snap2Json = JSON.parse(snap2Out.stdout) as {
        ok: boolean;
        snapshot: { diffMode: string; tree: string };
      };
      expect(snap2Json.ok).toBe(true);
      expect(snap2Json.snapshot.diffMode).toBe("diff");
      expect(snap2Json.snapshot.tree).toContain("count=1");

      // 6. browse close (retires lease and clears session cursor)
      const closeOut = await runCmd(["browse", "close", "--session", "demo", "--json"]);
      expect(closeOut.status, closeOut.stderr || closeOut.stdout).toBe(0);
      expect(existsSync(join(runtimeDir, "sessions", "demo.json"))).toBe(false);
      expect(existsSync(join(runtimeDir, "sessions", "demo.bearer"))).toBe(false);

      // 7. Wait for idle auto-shutdown of private daemon (1.2s idle timeout) -> 0 leaked PIDs!
      const waitDeadline = Date.now() + 6_000;
      while (Date.now() < waitDeadline && isProcessAlive(daemonPid)) {
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(isProcessAlive(daemonPid)).toBe(false);
    } finally {
      if (daemonPid > 0 && isProcessAlive(daemonPid)) {
        try {
          process.kill(daemonPid, "SIGKILL");
        } catch {
          // ignore
        }
      }
      await new Promise<void>((r) => fixtureServer.close(() => r()));
      rmSync(runtimeDir, { recursive: true, force: true });
    }
  }, 35_000);

  test("browse open persists pendingCreate cursor (0o600) and reuses exact Idempotency-Key after 503/dropped response", async () => {
    const runtimeDir = mkdtempSync(join(tmpdir(), "belljar-cli-pending-create-"));
    const cliEntry = resolve(import.meta.dir, "../src/cli.ts");
    const apiKey = "belljar_sk_cli_pending_create_idempotency";

    // Mock remote endpoint that records every POST /v1/leases idempotency-key and allocates at most 1 lease per key.
    // On the FIRST create attempt, it allocates the lease internally and returns 503 (simulating a lost response!).
    // On retry with the SAME idempotency-key, it returns the already-allocated lease!
    const seenCreateKeys: string[] = [];
    const leasesByKey = new Map<string, string>();
    let failFirstCreateWith503 = true;
    let failNextWith429 = false;
    let leaseSeq = 0;

    const mockServer = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};

      if (req.method === "POST" && url.pathname === "/v1/leases") {
        const idemKey = String(req.headers["idempotency-key"] ?? "");
        seenCreateKeys.push(idemKey);

        if (failNextWith429) {
          failNextWith429 = false;
          res.writeHead(429, { "content-type": "application/json", "retry-after": "1" });
          res.end(
            JSON.stringify({
              error: { code: "capacity_refused", reason: "max_active_slots_reached", requestId: "r-429" },
            }),
          );
          return;
        }

        let leaseId = leasesByKey.get(idemKey);
        if (!leaseId) {
          leaseSeq += 1;
          leaseId = `lease_mock_${leaseSeq}`;
          leasesByKey.set(idemKey, leaseId);
        }

        if (failFirstCreateWith503) {
          failFirstCreateWith503 = false;
          // Lease WAS allocated, but response is lost / 503!
          res.writeHead(503, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              error: { code: "placement_unknown", reason: "upstream_response_dropped", requestId: "r-503" },
            }),
          );
          return;
        }

        const now = Date.now();
        res.writeHead(201, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            handle: leaseId,
            acquired: {
              ok: true,
              leaseId,
              requestId: "req-1",
              principalId: "p1",
              generation: 2,
              state: "ready",
              acquiredAtMs: now,
              deadlineMs: now + 60_000,
            },
            status: {
              leaseId,
              generation: 2,
              state: "ready",
              deadlineMs: now + 60_000,
              ready: {
                lease: {
                  leaseId,
                  requestId: "req-1",
                  principalId: "p1",
                  generation: 2,
                  state: "ready",
                  acquiredAtMs: now,
                  readyAtMs: now,
                  deadlineMs: now + 60_000,
                },
                receipt: {
                  leaseId,
                  generation: 2,
                  totalMs: 1,
                  phases: { acquireMs: 1, launchMs: 0, probeMs: 0 },
                  engineVersion: "mock",
                  engineDigest: "sha256:mock",
                  readyAtMs: now,
                },
              },
              owner: {
                grantId: "gr_owner_1",
                token: "belljar_g1_gr_owner_1_mocktoken",
                generation: 2,
                scope: "owner_bootstrap",
                capability: "full",
                expiresAtMs: now + 60_000,
              },
            },
          }),
        );
        return;
      }

      if (req.method === "POST" && url.pathname.endsWith("/control") && body.op === "attach") {
        const now = Date.now();
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            grant: {
              grantId: "gr_sess_1",
              token: "belljar_g1_gr_sess_1_mocktoken",
              generation: 2,
              scope: "session",
              capability: "full",
              expiresAtMs: now + 60_000,
            },
            meta: {
              seq: 1,
              latestSnapshotId: 0,
              humanInteractionSeq: 0,
              handoffState: "idle",
              networkEnabled: false,
            },
          }),
        );
        return;
      }

      if (req.method === "POST" && url.pathname.endsWith("/ops")) {
        if (body.op === "handoffPause" || body.op === "handoffResume") {
          const paused = body.op === "handoffPause";
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              value: { state: paused ? "paused_for_human" : "resumed" },
              meta: { handoffState: paused ? "paused_for_human" : "active" },
            }),
          );
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            value: {
              finalUrl: "https://example.test/page",
              status: 200,
              navMs: 5,
              receipt: { outcome: "ok", url: "https://example.test/page" },
            },
            meta: {
              seq: 2,
              latestSnapshotId: 1,
              humanInteractionSeq: 0,
              handoffState: "idle",
              networkEnabled: false,
            },
          }),
        );
        return;
      }

      if (req.method === "DELETE" && url.pathname.startsWith("/v1/leases/")) {
        const now = Date.now();
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            leaseId: "lease_mock_1",
            generation: 2,
            reason: "completed",
            outcome: "clean",
            revokedAtMs: now,
            reapedAtMs: now,
            idempotentReplay: false,
          }),
        );
        return;
      }

      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "not_found", requestId: "r-404" } }));
    });
    mockServer.listen(0, "127.0.0.1");
    await once(mockServer, "listening");
    const mockEndpoint = `http://127.0.0.1:${(mockServer.address() as net.AddressInfo).port}`;

    const env = {
      ...process.env,
      BELLJAR_RUNTIME_DIR: runtimeDir,
      BELLJAR_API_KEY: apiKey,
    };

    const runCmd = (args: string[]): Promise<{ status: number; stdout: string; stderr: string }> =>
      new Promise((resolveCmd, rejectCmd) => {
        const child = spawn(process.execPath, [cliEntry, ...args], {
          env,
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (d: Buffer) => {
          stdout += d.toString("utf8");
        });
        child.stderr.on("data", (d: Buffer) => {
          stderr += d.toString("utf8");
        });
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          rejectCmd(new Error(`CLI command timed out: ${args.join(" ")}`));
        }, 15_000);
        child.once("exit", (code) => {
          clearTimeout(timer);
          resolveCmd({ status: code ?? -1, stdout, stderr });
        });
        child.once("error", (err) => {
          clearTimeout(timer);
          rejectCmd(err);
        });
      });

    try {
      const statePath = join(runtimeDir, "sessions", "p17.json");

      // 1. First `browse open` gets 503 after server allocated lease -> MUST persist pendingCreate (0o600)!
      const attempt1 = await runCmd([
        "browse",
        "open",
        "https://example.test/page",
        "--session",
        "p17",
        "--endpoint",
        mockEndpoint,
        "--json",
      ]);
      expect(attempt1.status).not.toBe(0);
      expect(existsSync(statePath)).toBe(true);
      expect(statSync(statePath).mode & 0o777).toBe(0o600);
      const pendingOnDisk = JSON.parse(readFileSync(statePath, "utf8")) as {
        pendingCreate?: { idempotencyKey: string; endpoint: string; targetUrl: string };
      };
      expect(pendingOnDisk.pendingCreate?.idempotencyKey).toBe(seenCreateKeys[0]);
      expect(pendingOnDisk.pendingCreate?.endpoint).toBe(mockEndpoint);
      expect(pendingOnDisk.pendingCreate?.targetUrl).toBe("https://example.test/page");

      // 2. Retry `browse open` -> MUST send the EXACT SAME Idempotency-Key and allocate strictly 1 lease!
      const attempt2 = await runCmd([
        "browse",
        "open",
        "https://example.test/page",
        "--session",
        "p17",
        "--endpoint",
        mockEndpoint,
        "--json",
      ]);
      expect(attempt2.status, attempt2.stderr || attempt2.stdout).toBe(0);
      expect(seenCreateKeys.length).toBe(2);
      expect(seenCreateKeys[1]).toBe(seenCreateKeys[0]);
      expect(leaseSeq).toBe(1);

      // Session state file is now replaced by live lease cursor (no pendingCreate left)
      const liveState = JSON.parse(readFileSync(statePath, "utf8")) as {
        handle?: string;
        pendingCreate?: unknown;
      };
      expect(liveState.handle).toBe("lease_mock_1");
      expect(liveState.pendingCreate).toBeUndefined();

      for (const [command, state] of [
        ["handoff", "paused_for_human"],
        ["resume", "active"],
      ] as const) {
        const result = await runCmd(["browse", command, "--session", "p17", "--json"]);
        expect(result.status, result.stderr).toBe(0);
        expect(JSON.parse(result.stdout)).toEqual({ ok: true, session: "p17", state });
      }

      // 3. Definite 429 refusal MUST clear pendingCreate so a subsequent open uses a fresh key
      failNextWith429 = true;
      const refusedAttempt = await runCmd([
        "browse",
        "open",
        "https://example.test/page",
        "--session",
        "p17-refused",
        "--endpoint",
        mockEndpoint,
        "--json",
      ]);
      expect(refusedAttempt.status).toBe(3);
      expect(existsSync(join(runtimeDir, "sessions", "p17-refused.json"))).toBe(false);
    } finally {
      await new Promise<void>((r) => mockServer.close(() => r()));
      rmSync(runtimeDir, { recursive: true, force: true });
    }
  }, 25_000);

  test("post-create nav failure with timed-out cleanup DELETE preserves pendingCreate cursor for retry", async () => {
    const runtimeDir = mkdtempSync(join(tmpdir(), "belljar-cli-cleanup-timeout-"));
    const cliEntry = resolve(import.meta.dir, "../src/cli.ts");
    const apiKey = "belljar_sk_cli_cleanup_timeout_key";

    const seenCreateKeys: string[] = [];
    let deleteAttempts = 0;
    let failNavOnce = true;
    const hungDeleteSockets = new Set<net.Socket>();

    const mockServer = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};

      if (req.method === "POST" && url.pathname === "/v1/leases") {
        const idemKey = String(req.headers["idempotency-key"] ?? "");
        seenCreateKeys.push(idemKey);
        const now = Date.now();
        res.writeHead(201, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            handle: "lease_cleanup_handle",
            acquired: {
              ok: true,
              leaseId: "lease_cleanup_id",
              requestId: "req-cleanup-1",
              principalId: "p1",
              generation: 2,
              state: "ready",
              acquiredAtMs: now,
              deadlineMs: now + 60_000,
            },
            status: {
              leaseId: "lease_cleanup_id",
              generation: 2,
              state: "ready",
              deadlineMs: now + 60_000,
              ready: {
                lease: {
                  leaseId: "lease_cleanup_id",
                  requestId: "req-cleanup-1",
                  principalId: "p1",
                  generation: 2,
                  state: "ready",
                  acquiredAtMs: now,
                  readyAtMs: now,
                  deadlineMs: now + 60_000,
                },
                receipt: {
                  leaseId: "lease_cleanup_id",
                  generation: 2,
                  totalMs: 1,
                  phases: { acquireMs: 1, launchMs: 0, probeMs: 0 },
                  engineVersion: "mock",
                  engineDigest: "sha256:mock",
                  readyAtMs: now,
                },
              },
              owner: {
                grantId: "gr_owner_p21",
                token: "belljar_g1_gr_owner_p21_mock",
                generation: 2,
                scope: "owner_bootstrap",
                capability: "full",
                expiresAtMs: now + 60_000,
              },
            },
          }),
        );
        return;
      }

      if (req.method === "POST" && url.pathname.endsWith("/control") && body.op === "attach") {
        const now = Date.now();
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            grant: {
              grantId: "gr_sess_p21",
              token: "belljar_g1_gr_sess_p21_mock",
              generation: 2,
              scope: "session",
              capability: "full",
              expiresAtMs: now + 60_000,
            },
            meta: {
              seq: 1,
              latestSnapshotId: 0,
              humanInteractionSeq: 0,
              handoffState: "active",
              networkEnabled: false,
            },
          }),
        );
        return;
      }

      if (req.method === "POST" && url.pathname.endsWith("/ops")) {
        if (failNavOnce) {
          failNavOnce = false;
          res.writeHead(502, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              error: { code: "service_unavailable", reason: "nav_upstream_failed", requestId: "r-nav" },
            }),
          );
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            value: {
              finalUrl: "https://example.test/p21",
              status: 200,
              navMs: 4,
              receipt: { outcome: "ok", url: "https://example.test/p21" },
            },
            meta: {
              seq: 2,
              latestSnapshotId: 1,
              humanInteractionSeq: 0,
              handoffState: "active",
              networkEnabled: false,
            },
          }),
        );
        return;
      }

      if (req.method === "DELETE" && url.pathname.startsWith("/v1/leases/")) {
        deleteAttempts += 1;
        // Intentionally hang DELETE so cleanup times out!
        if (req.socket) hungDeleteSockets.add(req.socket);
        return;
      }

      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "not_found", requestId: "r-404" } }));
    });
    mockServer.listen(0, "127.0.0.1");
    await once(mockServer, "listening");
    const mockEndpoint = `http://127.0.0.1:${(mockServer.address() as net.AddressInfo).port}`;

    const env = {
      ...process.env,
      BELLJAR_RUNTIME_DIR: runtimeDir,
      BELLJAR_API_KEY: apiKey,
      BELLJAR_CLEANUP_TIMEOUT_MS: "250",
    };

    const runCmd = (args: string[]): Promise<{ status: number; stdout: string; stderr: string }> =>
      new Promise((resolveCmd, rejectCmd) => {
        const child = spawn(process.execPath, [cliEntry, ...args], {
          env,
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (d: Buffer) => {
          stdout += d.toString("utf8");
        });
        child.stderr.on("data", (d: Buffer) => {
          stderr += d.toString("utf8");
        });
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          rejectCmd(new Error(`CLI command timed out: ${args.join(" ")}`));
        }, 15_000);
        child.once("exit", (code) => {
          clearTimeout(timer);
          resolveCmd({ status: code ?? -1, stdout, stderr });
        });
        child.once("error", (err) => {
          clearTimeout(timer);
          rejectCmd(err);
        });
      });

    try {
      const statePath = join(runtimeDir, "sessions", "p21.json");

      // 1. First browse open: create succeeds, nav fails (502), cleanup DELETE times out -> pendingCreate MUST remain!
      const attempt1 = await runCmd([
        "browse",
        "open",
        "https://example.test/p21",
        "--session",
        "p21",
        "--endpoint",
        mockEndpoint,
        "--json",
      ]);
      expect(attempt1.status).not.toBe(0);
      expect(deleteAttempts).toBe(1);
      expect(existsSync(statePath)).toBe(true);
      const saved = JSON.parse(readFileSync(statePath, "utf8")) as {
        pendingCreate?: { idempotencyKey: string; handle?: string; leaseId?: string; generation?: number };
      };
      expect(saved.pendingCreate?.idempotencyKey).toBe(seenCreateKeys[0]);
      expect(saved.pendingCreate?.handle).toBe("lease_cleanup_handle");
      expect(saved.pendingCreate?.leaseId).toBe("lease_cleanup_id");
      expect(saved.pendingCreate?.generation).toBe(2);

      // 2. Retry browse open -> MUST reuse the exact same idempotencyKey and succeed!
      const attempt2 = await runCmd([
        "browse",
        "open",
        "https://example.test/p21",
        "--session",
        "p21",
        "--endpoint",
        mockEndpoint,
        "--json",
      ]);
      expect(attempt2.status, attempt2.stderr || attempt2.stdout).toBe(0);
      expect(seenCreateKeys.length).toBe(2);
      expect(seenCreateKeys[1]).toBe(seenCreateKeys[0]);
    } finally {
      for (const s of hungDeleteSockets) s.destroy();
      await new Promise<void>((r) => mockServer.close(() => r()));
      rmSync(runtimeDir, { recursive: true, force: true });
    }
  }, 25_000);
});

describe("CLI --help, strict flag validation, and honest navigation errors", () => {
  test("daemon, router, oracle, eval, bench, bench-live, open, browse, and doctor --help/-h exit 0 without running suites", async () => {
    const cliEntry = resolve(import.meta.dir, "../src/cli.ts");
    const runSub = (
      args: string[],
    ): Promise<{ status: number; stdout: string; stderr: string; elapsedMs: number }> =>
      new Promise((resolveCmd, rejectCmd) => {
        const t0 = performance.now();
        const child = spawn(process.execPath, [cliEntry, ...args], {
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (d: Buffer) => {
          stdout += d.toString("utf8");
        });
        child.stderr.on("data", (d: Buffer) => {
          stderr += d.toString("utf8");
        });
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          rejectCmd(new Error(`Help command timed out (likely ran suite): ${args.join(" ")}`));
        }, 5_000);
        child.once("exit", (code) => {
          clearTimeout(timer);
          resolveCmd({ status: code ?? -1, stdout, stderr, elapsedMs: performance.now() - t0 });
        });
        child.once("error", (err) => {
          clearTimeout(timer);
          rejectCmd(err);
        });
      });

    const cases: Array<{ args: string[]; expectedText: string }> = [
      { args: ["daemon", "--help"], expectedText: "belljar daemon" },
      { args: ["daemon", "-h"], expectedText: "--allow-loopback-egress" },
      { args: ["daemon", "--help"], expectedText: "--fc-egress-transport" },
      { args: ["daemon", "--help"], expectedText: "--fc-netns-allow-ip-only-domain-policy" },
      { args: ["router", "--help"], expectedText: "belljar router" },
      { args: ["router", "-h"], expectedText: "--max-intents-per-tenant" },
      { args: ["oracle", "--help"], expectedText: "belljar oracle" },
      { args: ["eval", "--help"], expectedText: "belljar eval" },
      { args: ["bench", "--help"], expectedText: "belljar bench" },
      { args: ["bench-live", "--help"], expectedText: "belljar bench-live" },
      { args: ["open", "--help"], expectedText: "belljar open" },
      { args: ["browse", "--help"], expectedText: "belljar browse" },
      { args: ["browse", "open", "--help"], expectedText: "belljar browse" },
      { args: ["doctor", "--help"], expectedText: "belljar doctor" },
    ];

    for (const c of cases) {
      const res = await runSub(c.args);
      expect(res.status, `${c.args.join(" ")} stderr=${res.stderr}`).toBe(0);
      expect(res.stdout).toContain(c.expectedText);
    }
  }, 25_000);

  test("rejects unknown typo'd flags cleanly with exit 1", async () => {
    expect(await runCli(["open", "https://example.com", "--alow", "https://example.com"])).toBe(1);
    expect(await runCli(["open", "https://example.com", "--timeout-ms", "abc"])).toBe(1);
    expect(await runCli(["doctor", "--bogus-flag"])).toBe(1);
    expect(await runCli(["oracle", "--bogus-flag"])).toBe(1);
    expect(await runCli(["eval", "--bogus-flag"])).toBe(1);
    expect(await runCli(["bench", "--iterations", "notanumber"])).toBe(1);
    expect(await runCli(["browse", "snapshot", "--dif"])).toBe(1);
    expect(await runCli(["daemon", "--unknown-flag"])).toBe(1);
    expect(await runCli(["daemon", "--allow-loopback"])).toBe(1);
    expect(await runCli(["daemon", "--backend", "firecracker", "--fc-warm-pool", "foo"])).toBe(1);
    expect(await runCli(["daemon", "--backend", "firecracker", "--fc-vcpu", "2abc"])).toBe(1);
    expect(await runCli(["daemon", "--backend", "firecracker", "--fc-mem-mib", "2048abc"])).toBe(1);
    expect(await runCli(["router", "--unknown-flag"])).toBe(1);
    expect(await runCli(["router", "--port", "8780x", "--nodes", "http://127.0.0.1:8790"])).toBe(1);
  });

  test("parseDaemonCliArgs enforces strict int parsing (B6) and wires --fc-egress-transport (D1)", () => {
    expect(parseDaemonCliArgs(["--backend", "firecracker", "--fc-warm-pool", "foo"], {}).ok).toBe(false);
    expect(parseDaemonCliArgs(["--backend", "firecracker", "--fc-warm-pool", "2x"], {}).ok).toBe(false);
    expect(parseDaemonCliArgs(["--backend", "firecracker", "--fc-vcpu", "2abc"], {}).ok).toBe(false);
    expect(parseDaemonCliArgs(["--backend", "firecracker", "--fc-mem-mib", "2048abc"], {}).ok).toBe(false);
    expect(parseDaemonCliArgs(["--allow-loopback"], {}).ok).toBe(false);

    const netnsCli = parseDaemonCliArgs(
      [
        "--backend",
        "firecracker",
        "--fc-egress-transport",
        "netns_tap",
        "--fc-netns-allow-ip-only-domain-policy",
      ],
      {},
    );
    expect(netnsCli.ok).toBe(true);
    if (netnsCli.ok) {
      expect(netnsCli.config.firecracker?.egressTransport).toBe("netns_tap");
      expect(netnsCli.config.firecracker?.netnsAllowIpOnlyDomainPolicy).toBe(true);
    }

    const netnsEnv = parseDaemonCliArgs([], {
      BELLJAR_DAEMON_BACKEND: "firecracker",
      BELLJAR_FC_EGRESS_TRANSPORT: "netns_tap",
      BELLJAR_FC_NETNS_ALLOW_IP_ONLY_DOMAIN_POLICY: "1",
    });
    expect(netnsEnv.ok).toBe(true);
    if (netnsEnv.ok) {
      expect(netnsEnv.config.firecracker?.egressTransport).toBe("netns_tap");
      expect(netnsEnv.config.firecracker?.netnsAllowIpOnlyDomainPolicy).toBe(true);
    }

    const vsockCli = parseDaemonCliArgs(
      ["--backend", "firecracker", "--fc-egress-transport", "vsock_connect"],
      {},
    );
    expect(vsockCli.ok).toBe(true);
    if (vsockCli.ok) {
      expect(vsockCli.config.firecracker?.egressTransport).toBe("vsock_connect");
      expect(vsockCli.config.firecracker?.netnsAllowIpOnlyDomainPolicy).toBeUndefined();
    }

    const invalidTransport = parseDaemonCliArgs(
      ["--backend", "firecracker", "--fc-egress-transport", "raw_tun"],
      {},
    );
    expect(invalidTransport.ok).toBe(false);
  });

  test("daemon and router share secret precedence: secret file wins over env var (B5)", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "belljar-b5-precedence-"));
    const daemonKeyFile = join(tmpDir, "daemon.key");
    const daemonLocatorFile = join(tmpDir, "daemon.locator.json");
    const routerKeysFile = join(tmpDir, "router.keys");
    const fileSecret = "belljar_sk_from_secret_file_wins_123";
    const staleEnvSecret = "belljar_sk_stale_env_should_lose_456";
    writeFileSync(daemonKeyFile, `${fileSecret}\n`, { mode: 0o600 });
    writeFileSync(routerKeysFile, `tenant-file:k1:${fileSecret}\n`, { mode: 0o600 });

    const cliEntry = resolve(import.meta.dir, "../src/cli.ts");
    const daemonChild = spawn(
      process.execPath,
      [
        cliEntry,
        "daemon",
        "--host",
        "127.0.0.1",
        "--port",
        "0",
        "--api-key-file",
        daemonKeyFile,
        "--locator-file",
        daemonLocatorFile,
        "--idle-shutdown-ms",
        "15000",
      ],
      {
        env: {
          ...process.env,
          BELLJAR_DAEMON_API_KEY: staleEnvSecret,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    try {
      const waitDeadline = Date.now() + 8_000;
      while (Date.now() < waitDeadline && !existsSync(daemonLocatorFile)) {
        await new Promise((r) => setTimeout(r, 40));
      }
      expect(existsSync(daemonLocatorFile)).toBe(true);
      const locator = JSON.parse(readFileSync(daemonLocatorFile, "utf8")) as { url: string };

      const daemonEnvRes = await fetch(`${locator.url}/v1/leases/nonexistent`, {
        headers: { authorization: `Bearer ${staleEnvSecret}` },
      });
      expect(daemonEnvRes.status).toBe(401);

      const daemonFileRes = await fetch(`${locator.url}/v1/leases/nonexistent`, {
        headers: { authorization: `Bearer ${fileSecret}` },
      });
      expect(daemonFileRes.status).toBe(404);

      const routerExitCode = await runRouterMain(
        [
          "--host",
          "127.0.0.1",
          "--port",
          "0",
          "--nodes",
          `n1=${locator.url}`,
          "--api-keys-file",
          routerKeysFile,
          "--allow-ephemeral-intents",
          "--allow-ephemeral-secret",
        ],
        {
          BELLJAR_FLEET_API_KEYS: `tenant-env:k1:${staleEnvSecret}`,
        },
        {
          onServerReady: async (server, shutdown) => {
            try {
              const routerEnvRes = await fetch(`${server.origin}/v1/leases/nonexistent`, {
                headers: { authorization: `Bearer ${staleEnvSecret}` },
              });
              expect(routerEnvRes.status).toBe(401);

              const routerFileRes = await fetch(`${server.origin}/v1/leases/nonexistent`, {
                headers: { authorization: `Bearer ${fileSecret}` },
              });
              expect(routerFileRes.status).not.toBe(401);
            } finally {
              await shutdown();
            }
          },
        },
      );
      expect(routerExitCode).toBe(0);
    } finally {
      daemonChild.kill("SIGTERM");
      await once(daemonChild, "exit").catch(() => {});
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 20_000);

  test("open reports ok: false and exits non-zero when navigation hits connection refused", async () => {
    // Bind and immediately close a loopback server to obtain a guaranteed closed ephemeral port
    const probe = http.createServer();
    probe.listen(0, "127.0.0.1");
    await once(probe, "listening");
    const closedPort = (probe.address() as net.AddressInfo).port;
    await new Promise<void>((r) => probe.close(() => r()));

    const closedOrigin = `http://127.0.0.1:${closedPort}`;
    const cliEntry = resolve(import.meta.dir, "../src/cli.ts");
    const res = await new Promise<{ status: number; stdout: string; stderr: string }>(
      (resolveCmd, rejectCmd) => {
        const child = spawn(
          process.execPath,
          [cliEntry, "open", `${closedOrigin}/`, "--allow", closedOrigin, "--json"],
          { stdio: ["ignore", "pipe", "pipe"] },
        );
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (d: Buffer) => {
          stdout += d.toString("utf8");
        });
        child.stderr.on("data", (d: Buffer) => {
          stderr += d.toString("utf8");
        });
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          rejectCmd(new Error("open connection-refused test timed out"));
        }, 20_000);
        child.once("exit", (code) => {
          clearTimeout(timer);
          resolveCmd({ status: code ?? -1, stdout, stderr });
        });
        child.once("error", (err) => {
          clearTimeout(timer);
          rejectCmd(err);
        });
      },
    );

    expect(res.status).toBe(1);
    const parsed = JSON.parse(res.stdout) as { ok: boolean; error?: string };
    expect(parsed.ok).toBe(false);
    expect(parsed.error).toBeTruthy();
  }, 25_000);
});
