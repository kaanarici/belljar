// SPDX-License-Identifier: Apache-2.0
// A driver's multi-step Target.* command must not reach Chrome once stop or revoke has returned (R3 G1).
import { afterAll, beforeAll, expect, test } from "bun:test";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalLeaseProvider } from "@belljar/engine";
import { getGuardedControlBridge } from "@belljar/engine/internal";
import { createCdpBridgeServer } from "../src/index.ts";

const scratch = mkdtempSync(join(tmpdir(), "belljar-fence-"));
const tracePath = join(scratch, "cdp-trace.log");
const previousTrace = process.env.BELLJAR_CDP_TRACE;
let buys = 0;
let origin = "";
const srv = http.createServer((req, res) => {
  if (req.url?.startsWith("/buy")) buys++;
  res.end("<html><body>ok</body></html>");
});

beforeAll(async () => {
  process.env.BELLJAR_CDP_TRACE = tracePath;
  srv.listen(0, "127.0.0.1");
  await once(srv, "listening");
  origin = `http://127.0.0.1:${(srv.address() as net.AddressInfo).port}`;
});

afterAll(() => {
  if (previousTrace === undefined) delete process.env.BELLJAR_CDP_TRACE;
  else process.env.BELLJAR_CDP_TRACE = previousTrace;
  srv.close();
  rmSync(scratch, { recursive: true, force: true });
});

const traceLines = () => readFileSync(tracePath, "utf8").split("\n").filter(Boolean);
// Chrome starts some child targets paused; the engine's auto-attach custody (identity, guards, resume) answers
// Chrome's own events, not any writer's command, so it may run after the fence.
const CUSTODY = /"method":"(Runtime\.runIfWaitingForDebugger|Emulation\.setUserAgentOverride|Fetch\.enable)"/;
const framesSince = (mark: number) =>
  traceLines()
    .slice(mark)
    .filter((l) => !CUSTODY.test(l));

type Handle = NonNullable<ReturnType<typeof getGuardedControlBridge>>;
type Fence = "stop" | "revoke";

async function withDriver(
  run: (ctx: {
    handle: Handle;
    send: (method: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>;
    closed: Promise<number>;
  }) => Promise<void>,
): Promise<void> {
  writeFileSync(tracePath, "");
  const provider = new LocalLeaseProvider({ warmPoolSize: 0, maxConcurrent: 1 });
  try {
    const deadline = Date.now() + 60_000;
    const pending = await provider.acquire(
      {
        principalId: "fence",
        engineDigest: provider.engineInfo.digest,
        renderProfile: { mode: "headless-new", viewport: { width: 800, height: 600 } },
        egressPolicy: { allowLoopbackOrigins: [origin] },
        deadlineMs: deadline,
      },
      "fence",
      deadline,
    );
    if (!pending.ok) throw new Error("lease refused");
    const { lease, controlToken } = await provider.ready(pending);
    const control = await provider.openControl(lease, "full", { token: controlToken.token });
    const handle = getGuardedControlBridge(control);
    if (!handle) throw new Error("no guarded bridge");
    // Caches the lease's browser context: the worker guard's lookup then sends nothing, so it cannot be
    // mistaken for the first frame of a fenced tab switch.
    await handle.listTabs();
    const bridge = await createCdpBridgeServer({
      control,
      leaseId: lease.leaseId,
      generation: lease.generation,
      role: "owner",
      tokenHash: controlToken.tokenHash,
    });
    const ws = new WebSocket(bridge.wsUrl, {
      headers: { Authorization: `Bearer ${controlToken.token}` },
    } as unknown as string[]);
    await new Promise((resolve) => {
      ws.onopen = resolve;
    });
    const closed = new Promise<number>((resolve) => {
      ws.onclose = (e) => resolve(e.code);
    });
    let nextId = 1;
    const waiters = new Map<number, (msg: Record<string, unknown>) => void>();
    ws.onmessage = (e) => {
      const msg = JSON.parse(String(e.data)) as Record<string, unknown>;
      if (typeof msg.id === "number") waiters.get(msg.id)?.(msg);
    };
    const send = (method: string, params?: Record<string, unknown>) =>
      new Promise<Record<string, unknown>>((resolve) => {
        const id = nextId++;
        waiters.set(id, resolve);
        ws.send(JSON.stringify({ id, method, ...(params ? { params } : {}) }));
      });
    try {
      await run({ handle, send, closed });
    } finally {
      ws.close();
      await bridge.close();
      await provider.end(lease.leaseId, lease.generation, "completed");
    }
  } finally {
    await provider.close();
  }
}

/** Fences the driver at its current interval; returns the trace length at the moment the fence returned. */
function fenceNow(handle: Handle, how: Fence): number {
  const writerId = handle.writers.interval?.writer.id;
  if (!writerId) throw new Error("driver holds no interval");
  if (how === "stop") handle.writers.stop();
  else handle.writers.revoke(writerId);
  return traceLines().length;
}

const pageTargets = async (handle: Handle) => {
  const { targetInfos } = await handle.dispatchGuardedCdp<{ targetInfos: Array<Record<string, unknown>> }>(
    "Target.getTargets",
    undefined,
    { scope: "browser" },
  );
  return targetInfos.filter((t) => t.type === "page").map((t) => String(t.targetId));
};

for (const how of ["stop", "revoke"] as const) {
  test(`createTarget(url): ${how} between its inner round trips sends nothing more to Chrome`, async () => {
    buys = 0;
    await withDriver(async ({ handle, send, closed }) => {
      const orig = handle.dispatchGuardedCdp.bind(handle);
      const refused: string[] = [];
      let mark = -1;
      (handle as { dispatchGuardedCdp: Handle["dispatchGuardedCdp"] }).dispatchGuardedCdp = ((
        method: string,
        params?: Record<string, unknown>,
        options?: Parameters<Handle["dispatchGuardedCdp"]>[2],
      ) => {
        if (method === "Target.getTargetInfo" && mark < 0 && handle.writers.interval) {
          mark = fenceNow(handle, how);
        }
        const sent = orig(method, params, options);
        if (mark >= 0) sent.catch((e: { reason?: string }) => refused.push(`${method}:${e.reason}`));
        return sent;
      }) as Handle["dispatchGuardedCdp"];
      void send("Target.createTarget", { url: `${origin}/buy?qty=1` });
      expect(await closed).toBe(4403);
      await Bun.sleep(1500);
      expect(mark).toBeGreaterThanOrEqual(0);
      expect(framesSince(mark)).toEqual([]);
      expect(refused).toEqual(["Target.getTargetInfo:controller_busy", "Page.navigate:controller_busy"]);
      expect(buys).toBe(0);
    });
  }, 90_000);
}

test("closeTarget: stop after the gate check and before the close keeps the tab open", async () => {
  await withDriver(async ({ handle, send, closed }) => {
    const created = (await send("Target.createTarget", { url: "about:blank" })).result as {
      targetId: string;
    };
    const before = await pageTargets(handle);
    expect(before).toContain(created.targetId);
    const orig = handle.closeTab.bind(handle);
    let mark = -1;
    let refusal = "";
    handle.closeTab = (targetId: string) => {
      mark = fenceNow(handle, "stop");
      const sent = orig(targetId);
      sent.catch((e: { reason?: string }) => {
        refusal = String(e.reason);
      });
      return sent;
    };
    void send("Target.closeTarget", { targetId: created.targetId });
    expect(await closed).toBe(4403);
    await Bun.sleep(500);
    expect(mark).toBeGreaterThanOrEqual(0);
    expect(framesSince(mark)).toEqual([]);
    expect(refusal).toBe("controller_busy");
    expect(await pageTargets(handle)).toEqual(before);
  });
}, 90_000);

test("activateTarget: stop after the gate check and before the switch leaves the active tab unchanged", async () => {
  await withDriver(async ({ handle, send, closed }) => {
    const first = handle.sessionId;
    const created = (await send("Target.createTarget", { url: "about:blank", background: true })).result as {
      targetId: string;
    };
    expect(handle.sessionId).toBe(first);
    const orig = handle.switchTab.bind(handle);
    let mark = -1;
    let refusal = "";
    handle.switchTab = (targetId: string) => {
      mark = fenceNow(handle, "stop");
      const sent = orig(targetId);
      sent.catch((e: { reason?: string }) => {
        refusal = String(e.reason);
      });
      return sent;
    };
    void send("Target.activateTarget", { targetId: created.targetId });
    expect(await closed).toBe(4403);
    await Bun.sleep(500);
    expect(mark).toBeGreaterThanOrEqual(0);
    expect(framesSince(mark)).toEqual([]);
    expect(refusal).toBe("controller_busy");
    expect(handle.sessionId).toBe(first);
  });
}, 90_000);
