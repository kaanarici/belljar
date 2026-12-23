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
// Chrome starts new targets paused; the engine's auto-attach custody (identity, guards, resume) answers Chrome's own
// events, not any writer's command, so it may run after the fence. A tab that opened is made ready and stays blank.
const CUSTODY =
  /"method":"(Page\.enable|Network\.enable|Emulation\.set(UserAgentOverride|FocusEmulationEnabled)|Target\.setAutoAttach|Runtime\.runIfWaitingForDebugger)"/;
const framesSince = (mark: number) =>
  traceLines()
    .slice(mark)
    .filter((l) => !CUSTODY.test(l));

type Control = Parameters<Parameters<typeof withLease>[0]>[0]["control"];
type Fence = "stop" | "revoke";

async function withDriver(
  run: (ctx: {
    control: Control;
    send: Awaited<ReturnType<typeof connect>>["ask"];
    closed: Promise<number>;
  }) => Promise<void>,
): Promise<void> {
  writeFileSync(tracePath, "");
  await withLease(
    async ({ control, endpoint }) => {
      // Finds the lease's browser context first, so that looking it up is not taken for the first frame of a
      // fenced command.
      await control.listTabs();
      const { wsUrl, token } = await endpoint("owner");
      const driver = await connect(wsUrl, token);
      await run({ control, send: driver.ask, closed: driver.closed });
      driver.close();
    },
    [origin],
  );
}

/** Fences the driver at its current interval; returns the trace length at the moment the fence returned. */
function fenceNow(control: Control, how: Fence): number {
  const writerId = control.writers.interval?.writer.id;
  if (!writerId) throw new Error("driver holds no interval");
  if (how === "stop") control.writers.stop();
  else control.writers.revoke(writerId);
  return traceLines().length;
}

const pageTargets = async (control: Control) => {
  const all = await control.send<{ targetInfos: { type: string; targetId: string }[] }>(
    "Target.getTargets",
    undefined,
    {
      isForBrowser: true,
    },
  );
  return all.targetInfos.filter(({ type }) => type === "page").map(({ targetId }) => targetId);
};

for (const how of ["stop", "revoke"] as const) {
  test(`createTarget(url): ${how} between its inner round trips sends nothing more to Chrome`, async () => {
    buys = 0;
    await withDriver(async ({ control, send, closed }) => {
      const { cdp } = control;
      const orig = cdp.send.bind(cdp);
      const refused: string[] = [];
      let [isCreated, mark] = [false, -1];
      cdp.send = ((method: string, params?: object, to?: string) => {
        if (isCreated && mark < 0) mark = fenceNow(control, how);
        isCreated ||= method === "Target.createTarget";
        const sent = orig(method, params, to);
        if (mark >= 0) sent.catch((e: { reason?: string }) => refused.push(`${method}:${e.reason}`));
        return sent;
      }) as typeof cdp.send;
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
  await withDriver(async ({ control, send, closed }) => {
    const created = (await send("Target.createTarget", { url: "about:blank" })).result as {
      targetId: string;
    };
    const before = await pageTargets(control);
    expect(before).toContain(created.targetId);
    const orig = control.closeTab.bind(control);
    let mark = -1;
    let refusal = "";
    control.closeTab = (targetId: string) => {
      mark = fenceNow(control, "stop");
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
    expect(await pageTargets(control)).toEqual(before);
  });
}, 90_000);

test("activateTarget: stop after the gate check and before the switch leaves the active tab unchanged", async () => {
  await withDriver(async ({ control, send, closed }) => {
    const first = control.sessionId;
    const created = (await send("Target.createTarget", { url: "about:blank", background: true })).result as {
      targetId: string;
    };
    expect(control.sessionId).toBe(first);
    const orig = control.switchTab.bind(control);
    let mark = -1;
    let refusal = "";
    control.switchTab = (targetId: string) => {
      mark = fenceNow(control, "stop");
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
    expect(control.sessionId).toBe(first);
  });
}, 90_000);
