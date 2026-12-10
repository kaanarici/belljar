import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { once } from "node:events";
import http from "node:http";
import type net from "node:net";
import type { ActionStep, ActOptions } from "@belljar/contracts";
import { LocalLeaseProvider, QuietCdpClient } from "@belljar/engine";
import { RuntimeSession } from "../src/session.ts";

// Locks the CDP command count of the hot act() paths on a real headless Chrome. A regression here adds a
// serial round trip to every agent action (and over vsock to the microVM), so it fails CI instead.
const BUDGET = { click: 7, clickDiff: 7, fill: 7 } as const;
const RUNS = Number(process.env.BELLJAR_ACT_BUDGET_RUNS ?? 5);

const PAGE = `<!doctype html><html><head><title>Budget</title></head><body>
<p id="count">0</p>
<button id="inc" onclick="document.getElementById('count').textContent = String(Number(document.getElementById('count').textContent) + 1)">Increment</button>
<input id="name" aria-label="Name">
</body></html>`;

const realSend = QuietCdpClient.prototype.send;
let recording: { sessionId: string; methods: string[] } | null = null;
QuietCdpClient.prototype.send = function (this: QuietCdpClient, method, params, sessionIdOrOptions, options) {
  const sid = typeof sessionIdOrOptions === "string" ? sessionIdOrOptions : sessionIdOrOptions?.sessionId;
  if (recording && sid === recording.sessionId) recording.methods.push(method);
  return realSend.call(this, method, params, sessionIdOrOptions, options);
} as typeof realSend;

describe("act() CDP command budget", () => {
  let srv: http.Server;
  let origin: string;
  let provider: LocalLeaseProvider;
  let session: RuntimeSession;
  let sessionId: string;
  let end: () => Promise<void>;

  beforeAll(async () => {
    srv = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(PAGE);
    });
    srv.listen(0, "127.0.0.1");
    await once(srv, "listening");
    origin = `http://127.0.0.1:${(srv.address() as net.AddressInfo).port}`;
    provider = new LocalLeaseProvider({ warmPoolSize: 0, maxConcurrent: 1 });
    const deadline = Date.now() + 120_000;
    const pending = await provider.acquire(
      {
        principalId: "act-budget",
        engineDigest: provider.engineInfo.digest,
        renderProfile: { mode: "headless-new", viewport: { width: 1280, height: 720 } },
        egressPolicy: { allowLoopbackOrigins: [origin] },
        deadlineMs: deadline,
      },
      "req-act-budget",
      deadline,
    );
    if (!pending.ok) throw new Error("lease acquisition failed");
    const { lease, controlToken } = await provider.ready(pending);
    const control = await provider.openControl(lease, "full", { token: controlToken.token });
    session = new RuntimeSession(control);
    sessionId = (control as unknown as { sessionId: string }).sessionId;
    end = async () => {
      await session.close();
      await provider.end(lease.leaseId, lease.generation, "completed");
    };
    await session.goto(`${origin}/`, { waitUntil: "load" });
    await session.snapshot();
  }, 120_000);

  afterAll(async () => {
    QuietCdpClient.prototype.send = realSend;
    await end?.();
    await provider?.close();
    await new Promise<void>((r) => srv?.close(() => r()));
  });

  async function measure(step: ActionStep, options?: ActOptions) {
    const counts: number[] = [];
    const wall: number[] = [];
    let methods: string[] = [];
    // One warm-up so the isolated world and Network state match the steady state an agent sees.
    await session.act(step, options);
    let lastSnapshotId = session.latestSnapshotId;
    for (let i = 0; i < RUNS; i++) {
      recording = { sessionId, methods: [] };
      const t0 = performance.now();
      const receipt = await session.act(step, options);
      wall.push(performance.now() - t0);
      methods = recording.methods;
      recording = null;
      expect(receipt.ok).toBe(true);
      expect(receipt.effect).toBe("confirmed");
      if (options?.returnSnapshot) {
        // The returned snapshot must be the settled page under the next gap-free id.
        const count = await session.act({ op: "extract", selector: "#count" });
        expect(receipt.snapshot?.snapshotId).toBe(session.latestSnapshotId);
        expect(receipt.snapshot?.snapshotId).toBe(lastSnapshotId + 1);
        expect(receipt.snapshot?.tree).toContain(String(count.value));
        lastSnapshotId = session.latestSnapshotId;
      }
      counts.push(methods.length);
    }
    wall.sort((a, b) => a - b);
    const median = wall[Math.floor(wall.length / 2)] ?? 0;
    console.log(
      `[act-budget] ${step.op}${options?.returnSnapshot ? `+${options.returnSnapshot}` : ""}: ` +
        `cdp=${Math.max(...counts)} median=${median.toFixed(1)}ms methods=${methods.join(",")}`,
    );
    return { maxCount: Math.max(...counts), median };
  }

  test("click", async () => {
    const { maxCount } = await measure({ op: "click", target: "#inc" });
    expect(maxCount).toBeLessThanOrEqual(BUDGET.click);
  }, 60_000);

  test("click + returnSnapshot diff", async () => {
    const { maxCount } = await measure({ op: "click", target: "#inc" }, { returnSnapshot: "diff" });
    expect(maxCount).toBeLessThanOrEqual(BUDGET.clickDiff);
  }, 60_000);

  test("fill", async () => {
    const { maxCount } = await measure({ op: "fill", target: "#name", value: "hello" });
    expect(maxCount).toBeLessThanOrEqual(BUDGET.fill);
  }, 60_000);
});
