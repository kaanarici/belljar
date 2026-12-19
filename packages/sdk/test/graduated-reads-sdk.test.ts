// SPDX-License-Identifier: Apache-2.0
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import http from "node:http";
import type net from "node:net";
import { resolve } from "node:path";
import type { LeaseProvider } from "@belljar/contracts";
import {
  type BelljarBrowser,
  createBrowser,
  type GraduatedReadPlan,
  GraduatedReadRequestError,
  qualifyGraduatedRead,
  RemoteLeaseProvider,
} from "../src/index.ts";

const API_KEY = "belljar_sk_sdk_graduated_0123456789abcdef";
const CAP_KEY = "belljar_cap_sdk_graduated_0123456789abcdef";

/** Real daemon HTTP server on a backend that refuses every lease: no Chrome binary is resolved or run. */
const DAEMON_CHILD = `
const cfg = JSON.parse(process.env.GR_CHILD_CFG);
const { startDaemon } = await import(cfg.daemonEntry);
const refuse = async () => { throw new Error("graduated reads must not open a browser lease"); };
const capacity = () => ({
  nodeId: "sdk-node", bootId: "boot-sdk-node", sampledAtMs: Date.now(), state: "accepting",
  engineDigest: "sha256:test", isolation: "process_single_use", renderModes: ["headless-new"],
  warmSlots: 0, activeSlots: 0, maxActiveSlots: 2, freeMemoryMiB: 4096, freeCores: 4,
  coldCost: { memoryMiB: 256, cores: 0.5 }, warmPromotionCost: { memoryMiB: 64, cores: 0.25 },
});
const server = startDaemon({
  nodeId: "sdk-node", bootId: "boot-sdk-node", hostname: "127.0.0.1", port: 0,
  customBackend: { provider: { acquire: refuse, ready: refuse, openControl: refuse, end: refuse },
    status: () => undefined, capacity, stopRefill: () => undefined, close: async () => undefined },
  apiKeys: [{ keyId: "sdk", key: cfg.apiKey, principalId: "sdk-tenant", allowAnyLoopback: true }],
  capacityReaderKeys: [cfg.capKey], allowLoopbackGraduatedReads: true,
});
const { createFleetRouterServer } = await import(cfg.fleetEntry);
const router = createFleetRouterServer({
  nodes: [{ nodeId: "sdk-node", origin: server.origin, capacityKey: cfg.capKey }],
  keyring: { activeKid: "rk1", keys: { rk1: "sdk-graduated-read-route-secret-material-v1" } },
  intentsDbPath: ":memory:", authTokens: [{ key: cfg.apiKey, tenantId: "sdk-tenant", keyId: "sdk" }],
  pollIntervalMs: 60000, allowLoopbackGraduatedReads: true,
});
await router.router.pool.pollAllNow();
console.log(JSON.stringify({ daemon: server.origin, router: router.origin }));
`;

/** A provider that refuses leases, so the local browser never resolves or launches Chrome. */
const refusingProvider: LeaseProvider = {
  acquire: async () => Promise.reject(new Error("no lease expected")),
  ready: async () => Promise.reject(new Error("no lease expected")),
  openControl: async () => Promise.reject(new Error("no lease expected")),
  end: async () => Promise.reject(new Error("no lease expected")),
};

let mode: "ok" | "drift" = "ok";
let fixture: http.Server;
let upstream = "";
let child: ChildProcess;
let origins: { daemon: string; router: string };

function qualifiedPlan(planId: string): GraduatedReadPlan {
  const url = `${upstream}/api/standings?season={{season}}`;
  const schema = {
    type: "object",
    properties: { ok: { type: "boolean" }, rows: { type: "array", items: { type: "unknown" } } },
  } as const;
  const workflow = {
    traceId: "trace-sdk",
    steps: [{ kind: "http_replay", seq: 1, method: "GET", url, expectedStatus: 200, expectedSchema: schema }],
  } as const;
  const result = qualifyGraduatedRead(workflow, {
    policy: { allowedOrigins: [], allowLoopbackOrigins: [upstream] },
    predicates: { 1: { requiredKeys: ["ok"], nonEmptyArrayPath: "rows", equals: { ok: true } } },
    planId,
  });
  if (!result.ok) throw new Error(`${result.reason}: ${result.detail}`);
  return result.plan;
}

beforeAll(async () => {
  fixture = http.createServer((req, res) => {
    const season = new URL(req.url ?? "/", "http://x").searchParams.get("season") ?? "";
    const rows = mode === "drift" ? "withdrawn" : [{ season, leader: "Norris" }];
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, rows }));
  });
  fixture.listen(0, "127.0.0.1");
  await once(fixture, "listening");
  upstream = `http://127.0.0.1:${(fixture.address() as net.AddressInfo).port}`;
  const cfg = {
    daemonEntry: resolve(import.meta.dir, "../../daemon/src/index.ts"),
    fleetEntry: resolve(import.meta.dir, "../../fleet/src/index.ts"),
    apiKey: API_KEY,
    capKey: CAP_KEY,
  };
  child = spawn(process.execPath, ["-e", DAEMON_CHILD], {
    env: { ...process.env, GR_CHILD_CFG: JSON.stringify(cfg) },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const [line] = (await once(child.stdout as NodeJS.ReadableStream, "data")) as [Buffer];
  origins = JSON.parse(line.toString("utf8")) as { daemon: string; router: string };
}, 30_000);

afterAll(async () => {
  if (child && child.exitCode === null) {
    const exited = once(child, "exit");
    child.kill("SIGKILL");
    await exited;
  }
  await new Promise<void>((done) => fixture.close(() => done()));
});

const targets: ReadonlyArray<[string, () => BelljarBrowser]> = [
  ["local createBrowser", () => createBrowser({ provider: refusingProvider })],
  ["remote daemon", () => createBrowser({ endpoint: origins.daemon, apiKey: API_KEY })],
  ["remote fleet router", () => createBrowser({ endpoint: origins.router, apiKey: API_KEY })],
];

describe("SDK graduated reads", () => {
  for (const [name, open] of targets) {
    test(`${name}: register, list, execute with audit, drift quarantine, delete`, async () => {
      const browser = open();
      const planId = `standings_${name.replaceAll(" ", "_")}`;
      const plan = qualifiedPlan(planId);
      const summary = await browser.registerGraduatedRead(plan, { auditEveryN: 2 });
      expect(summary).toMatchObject({
        planId,
        planDigest: plan.planDigest,
        auditEveryN: 2,
        quarantined: false,
      });
      expect((await browser.listGraduatedReads()).map((s) => s.planId)).toContain(planId);

      const first = await browser.executeGraduatedRead(planId, { params: { season: "2026" } });
      const second = await browser.executeGraduatedRead(planId, {
        params: { season: "2025" },
        concurrency: 2,
      });
      expect(first).toMatchObject({ ok: true, auditRequested: false });
      expect(second).toMatchObject({ ok: true, auditRequested: true });
      if (second.ok)
        expect(second.steps[0]?.data).toEqual({ ok: true, rows: [{ season: "2025", leader: "Norris" }] });

      mode = "drift";
      const drift = await browser.executeGraduatedRead(planId, { params: { season: "2024" } });
      mode = "ok";
      expect(drift).toMatchObject({
        ok: false,
        quarantine: true,
        reason: "schema_drift",
        planDigest: plan.planDigest,
      });
      const refused = await browser.executeGraduatedRead(planId, { params: { season: "2024" } });
      expect(refused).toMatchObject({ ok: false, quarantine: true, reason: "plan_quarantined" });
      const [listed] = (await browser.listGraduatedReads()).filter((s) => s.planId === planId);
      expect(listed).toMatchObject({ quarantined: true, quarantineReason: "schema_drift", hits: 2 });

      expect(await browser.deleteGraduatedRead(planId)).toBe(true);
      expect(await browser.deleteGraduatedRead(planId)).toBe(false);
      await browser.close();
    });
  }

  test("remote callers get typed errors for missing plans and bad requests", async () => {
    const provider = new RemoteLeaseProvider({ endpoint: origins.router, apiKey: API_KEY });
    const missing = provider.executeGraduatedRead("does_not_exist");
    await expect(missing).rejects.toBeInstanceOf(GraduatedReadRequestError);
    await expect(missing).rejects.toMatchObject({ status: 404, wireCode: "graduated_read_not_found" });
    const tampered = { ...qualifiedPlan("tampered"), traceId: "edited" };
    await expect(provider.registerGraduatedRead(tampered)).rejects.toMatchObject({
      status: 400,
      reason: "plan_digest_mismatch",
    });
    const stranger = new RemoteLeaseProvider({ endpoint: origins.daemon, apiKey: "belljar_sk_unknown" });
    await expect(stranger.listGraduatedReads()).rejects.toMatchObject({ status: 401, code: "unauthorized" });
  });
});
