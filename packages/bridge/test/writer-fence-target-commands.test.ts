// SPDX-License-Identifier: Apache-2.0
// A driver's multi-step Target.* command must not reach Chrome once stop or revoke has returned (R3 G1).
import { afterAll, beforeAll, expect, test } from "bun:test";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, withLease } from "./driver.ts";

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

type Handle = Parameters<Parameters<typeof withLease>[0]>[0]["handle"];
type Fence = "stop" | "revoke";

async function withDriver(
  run: (ctx: {
    handle: Handle;
    send: Awaited<ReturnType<typeof connect>>["ask"];
    closed: Promise<number>;
  }) => Promise<void>,
): Promise<void> {
  writeFileSync(tracePath, "");
  await withLease(
    async ({ handle, endpoint }) => {
      // Finds the lease's browser context first, so that looking it up is not taken for the first frame of a
      // fenced command.
      await handle.listTabs();
      const { wsUrl, token } = await endpoint("owner");
      const driver = await connect(wsUrl, token);
      await run({ handle, send: driver.ask, closed: driver.closed });
      driver.close();
    },
    [origin],
  );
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
      // The first refused step ends the command: it never gets as far as the navigation.
      expect(refused).toEqual(["Target.getTargetInfo:controller_busy"]);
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
