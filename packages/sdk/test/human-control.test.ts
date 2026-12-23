// SPDX-License-Identifier: Apache-2.0
// Who may act while a person or a driver holds the session, also when the network fails at the worst moment.
import { afterAll, expect, test } from "bun:test";
import { Daemon } from "../../daemon/test/harness.ts";
import { connect, refuse } from "./connect.ts";

const daemon = new Daemon();
afterAll(() => daemon.server.close());

/** A session on the daemon, and what it asked in order. Asks named in `failing` get a 503. */
async function setup() {
  const failing = new Set<string>();
  const { browser, asked } = connect(daemon, ({ body }, send) =>
    failing.has(JSON.parse(body || "{}").op) ? refuse(503, "service_unavailable") : send(),
  );
  const session = await browser.open({ allow: [] });
  asked.length = 0;
  const ops = () => asked.map(({ body }) => JSON.parse(body).op);
  const act = () =>
    session.act({ op: "press", key: "Enter" }).then(
      ({ effect }) => effect,
      ({ reason, message }) => {
        // Nobody is told to overrule the person who is reviewing the page, or who said no.
        if (!message.includes("Session is paused for handoff")) expect(message).not.toContain("resume()");
        return reason;
      },
    );
  return { session, failing, ops, act };
}
const busy = { reason: "controller_busy" };

test("a driver keeps everyone out until the server has cut it off", async () => {
  const { session, failing, ops, act } = await setup();
  const controller = await session.attach();
  failing.add("revoke");
  await expect(controller.release()).rejects.toThrow();
  expect(controller.released).toBe(false);
  expect(await act()).toBe("controller_busy");
  await expect(session.handoff().pause()).rejects.toMatchObject(busy);
  failing.clear();
  await Promise.all([controller.release(), controller.release()]);
  expect(controller.released).toBe(true);
  await session.handoff().pause();
  expect([ops()[0], ops().at(-1)]).toEqual(["issue", "handoffPause"]);
});

test("a review pauses before the link exists and ends the link before the agent goes on", async () => {
  const { session, ops, act } = await setup();
  const handoff = session.handoff();
  const answer = await session.withHumanControl(async ({ url }) => {
    expect(url).toContain("#token=");
    expect(handoff.state).toBe("paused_for_human");
    expect(await act()).toBe("controller_busy");
    await expect(handoff.resume()).rejects.toMatchObject(busy);
    await expect(session.attach()).rejects.toMatchObject(busy);
    await expect(session.withHumanControl(async () => "resume")).rejects.toMatchObject(busy);
    return "resume";
  });
  expect(answer).toBe("resume");
  expect(ops()).toEqual(["handoffPause", "issue", "handoffPause", "revoke", "handoffResume"]);
  expect(handoff.state).toBe("active");
});

for (const ending of ["no", "timeout", "error", "link that cannot be cut"] as const)
  test(`after a ${ending} the agent stays locked out until a person approves`, async () => {
    const { session, failing, act } = await setup();
    const review = session.withHumanControl(
      async () => {
        if (ending === "error") throw new Error("review tool broke");
        if (ending === "timeout") return new Promise<never>(() => {});
        if (ending === "link that cannot be cut") failing.add("revoke");
        return ending === "no" ? "cancel" : "resume";
      },
      { ttlMs: ending === "timeout" ? 1_000 : 30_000 },
    );
    if (ending === "no" || ending === "timeout") expect(await review).toBe("cancel");
    else await expect(review).rejects.toThrow();
    expect(session.handoff().state).toBe("paused_for_human");
    expect(await act()).toBe("controller_busy");
    failing.clear();
    const again = session.withHumanControl(async () => "resume");
    if (ending === "link that cannot be cut") {
      // The first person may still be looking, so nobody else is let in.
      await expect(again).rejects.toMatchObject(busy);
      return;
    }
    expect(await again).toBe("resume");
    expect(session.handoff().state).toBe("active");
  });

test("a link that never opened gives control back, but not past an earlier no", async () => {
  const { session, failing } = await setup();
  failing.add("issue");
  await expect(session.withHumanControl(async () => "resume")).rejects.toThrow();
  expect(session.handoff().state).toBe("active");
  failing.clear();
  expect(await session.withHumanControl(async () => "cancel")).toBe("cancel");
  failing.add("issue");
  await expect(session.withHumanControl(async () => "resume")).rejects.toThrow();
  expect(session.handoff().state).toBe("paused_for_human");
  failing.clear();
  expect(await session.withHumanControl(async () => "resume")).toBe("resume");
  expect(session.handoff().state).toBe("active");
});
