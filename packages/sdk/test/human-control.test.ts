import { expect, test } from "bun:test";
import { RemoteBrowserControl, RemoteLeaseProvider } from "../src/remote-provider.ts";
import { BrowserSession } from "../src/session.ts";
import { createRemoteSessionOps } from "../src/session-ops.ts";

function reviewFixture(options: { ttlMs?: number; refuseClose?: boolean; refuseOpen?: boolean } = {}) {
  const calls: string[] = [];
  const meta = {
    seq: 0,
    handoffState: "active",
    latestSnapshotId: 0,
    humanInteractionSeq: 0,
    networkEnabled: false,
  } as const;
  const provider = new RemoteLeaseProvider({
    endpoint: "http://127.0.0.1:1234",
    apiKey: "fixture",
    fetch: (async (_url: string, init: RequestInit) => {
      const { op, mode, scope } = JSON.parse(String(init.body));
      calls.push(op);
      if (op === "issue" && options.refuseOpen) return new Response(null, { status: 503 });
      if (op === "issue")
        return Response.json({
          endpoint: { scope, mode, url: "http://127.0.0.1:1234/view", discoveryPath: "/cdp", wsPath: "/ws" },
          grant: { grantId: "view", token: "fixture", expiresAtMs: Date.now() + (options.ttlMs ?? 5000) },
        });
      if (op === "revoke") return new Response(null, { status: options.refuseClose ? 503 : 204 });
      if (op !== "handoffPause" && op !== "handoffResume" && op !== "handoffCancel") {
        throw new Error(`Unexpected ${op}`);
      }
      const paused = op === "handoffPause";
      return Response.json({
        value: { state: paused ? "paused_for_human" : op === "handoffCancel" ? "active" : "resumed" },
        meta: { ...meta, seq: calls.length, handoffState: paused ? "paused_for_human" : "active" },
      });
    }) as typeof fetch,
  });
  const lease = { leaseId: "fixture", generation: 1 };
  const control = new RemoteBrowserControl({
    ...lease,
    role: "owner",
    capability: "full",
    handle: "fixture",
    provider,
    initialMeta: meta,
    sessionGrant: {
      grantId: "test",
      token: "fixture",
      generation: 1,
      scope: "session",
      capability: "full",
      expiresAtMs: Date.now() + 60000,
    },
  });
  const session = new BrowserSession({
    lease,
    control,
    provider,
    runtime: createRemoteSessionOps(control),
  } as unknown as ConstructorParameters<typeof BrowserSession>[0]);
  return { session, calls };
}

test("remote controller release stays exclusive until revocation succeeds", async () => {
  const options = { refuseClose: true };
  const { session, calls } = reviewFixture(options);
  const controller = await session.attach();
  await expect(controller.release()).rejects.toThrow();
  expect(controller.released).toBe(false);
  await expect(session.handoff().pause()).rejects.toMatchObject({ reason: "controller_busy" });
  options.refuseClose = false;
  await Promise.all([controller.release(), controller.release()]);
  expect(controller.released).toBe(true);
  await session.handoff().pause();
  expect(calls).toEqual(["issue", "revoke", "revoke", "handoffPause"]);
});

test("remote review pauses before sharing and closes before resuming", async () => {
  const { session, calls } = reviewFixture();
  const handoff = session.handoff();
  expect(
    await session.withHumanControl(async ({ url }) => {
      expect(url).toContain("/view#");
      expect(handoff.state).toBe("paused_for_human");
      expect((await session.act({ op: "click", target: "@e1" })).evidence.reason).toBe("controller_busy");
      await expect(handoff.resume()).rejects.toMatchObject({ reason: "controller_busy" });
      await expect(session.attach()).rejects.toMatchObject({ reason: "controller_busy" });
      return "resume";
    }),
  ).toBe("resume");
  expect(calls).toEqual(["handoffPause", "issue", "handoffPause", "revoke", "handoffResume"]);
  expect(handoff.state).toBe("active");
});

test("cancel, timeout and review errors keep the agent locked out until a person approves", async () => {
  for (const scenario of ["cancel", "timeout", "error", "revoke"]) {
    const { session, calls } = reviewFixture({
      ttlMs: scenario === "timeout" ? 15 : 5000,
      refuseClose: scenario === "revoke",
    });
    const result = session.withHumanControl(async () => {
      if (scenario === "error") throw new Error("Review failed");
      if (scenario === "timeout") return new Promise<never>(() => {});
      return scenario === "cancel" ? "cancel" : "resume";
    });
    if (scenario === "error" || scenario === "revoke") await expect(result).rejects.toThrow();
    else expect(await result).toBe("cancel");
    // The server hears the no before the link closes; in "revoke" the person approved.
    const no = scenario === "revoke" ? [] : ["handoffPause"];
    expect(calls).toEqual(["handoffPause", "issue", "handoffPause", ...no, "revoke"]);
    expect(session.handoff().state).toBe("paused_for_human");
    const again = session.withHumanControl(async () => "resume");
    if (scenario === "revoke") {
      // The first viewer may still be connected, so nobody else is let in.
      await expect(again).rejects.toMatchObject({ reason: "controller_busy" });
      continue;
    }
    expect(await again).toBe("resume");
    expect(session.handoff().state).toBe("active");
  }
});

test("a view that never opened gives control back, but not past an earlier undecided review", async () => {
  const options: { refuseOpen?: boolean } = { refuseOpen: true };
  const { session } = reviewFixture(options);
  await expect(session.withHumanControl(async () => "resume")).rejects.toThrow();
  expect(session.handoff().state).toBe("active");
  options.refuseOpen = false;
  expect(await session.withHumanControl(async () => "cancel")).toBe("cancel");
  options.refuseOpen = true;
  await expect(session.withHumanControl(async () => "resume")).rejects.toThrow();
  expect(session.handoff().state).toBe("paused_for_human");
  options.refuseOpen = false;
  expect(await session.withHumanControl(async () => "resume")).toBe("resume");
  expect(session.handoff().state).toBe("active");
});
