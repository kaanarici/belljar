// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import { AUTOMATION, assertBoundWriterLive, type Writer, WriterGate } from "../src/writer-gate.ts";

const driver: Writer = { kind: "driver", id: "grant-driver" };
const human: Writer = { kind: "human", id: "grant-human" };

function tryEnter(gate: WriterGate, writer: Writer, turn?: number) {
  try {
    const ticket = gate.enter(writer, turn);
    ticket.wrote();
    return { ok: true as const, ticket };
  } catch (error) {
    return { ok: false as const, reason: (error as { reason?: string }).reason };
  }
}

describe("WriterGate", () => {
  test("three writers that saw the same turn: exactly one wins, in every order", () => {
    const orders = [
      [AUTOMATION, driver, human],
      [AUTOMATION, human, driver],
      [driver, AUTOMATION, human],
      [driver, human, AUTOMATION],
      [human, AUTOMATION, driver],
      [human, driver, AUTOMATION],
    ];
    for (let i = 0; i < 120; i++) {
      const gate = new WriterGate();
      const order = orders[i % orders.length] as Writer[];
      const seen = gate.turn;
      const results = order.map((w) => tryEnter(gate, w, seen));
      // Even after the winner's write finishes, a racer holding the old turn stays refused.
      for (const r of results) if (r.ok) r.ticket[Symbol.dispose]();
      const late = order.map((w) => tryEnter(gate, w, seen));
      expect(results.filter((r) => r.ok)).toHaveLength(1);
      expect(results[0]?.ok).toBe(true);
      expect(late.filter((r) => r.ok && r.ticket.turn !== results[0]?.ticket?.turn)).toHaveLength(0);
    }
  });

  test("a driver that wrote and lost its socket keeps automation paused until a reviewed return", () => {
    const gate = new WriterGate();
    const closed: string[] = [];
    gate.addChannel(driver.id, () => closed.push("socket"));
    const t = gate.enter(driver);
    t.wrote();
    t[Symbol.dispose]();
    expect(() => gate.enter(AUTOMATION)).toThrow(/driver holds control/);
    gate.release(driver.id); // still has a channel: nothing changes
    expect(gate.interval?.state).toBe("open");
    gate.revoke(driver.id);
    expect(closed).toEqual(["socket"]);
    expect(gate.interval?.state).toBe("held");
    expect(gate.paused).toBe(true);
    expect(() => gate.takeBack()).toThrow(/interval_held/);
    const back = gate.takeBack({ reviewed: true });
    expect(back.interval).toEqual({ writer: "driver", writes: 1, outcome: "held" });
    expect(gate.paused).toBe(false);
    expect(() => gate.enter(driver)).toThrow(/revoked/);
    gate.enter(AUTOMATION)[Symbol.dispose]();
  });

  test("a driver whose route restarted continues its held interval on a fresh grant from the same issuer", () => {
    const gate = new WriterGate();
    const before: Writer = { kind: "driver", id: "grant-a", issuer: "session-1" };
    const after: Writer = { kind: "driver", id: "grant-b", issuer: "session-1" };
    const drop = gate.addChannel(before.id, () => {});
    const t = gate.enter(before);
    t.wrote();
    t[Symbol.dispose]();
    drop();
    gate.release(before.id);
    expect(gate.interval?.state).toBe("held");
    const turn = gate.turn;
    const again = gate.enter(after);
    again.wrote();
    expect(t.live()).toBe(false);
    again[Symbol.dispose]();
    expect(gate.interval).toMatchObject({ writer: after, writes: 2, state: "open" });
    expect(gate.turn).toBe(turn);
    expect(() => gate.enter(before)).toThrow(/driver holds control \(open\)/);
    expect(() => gate.enter(AUTOMATION)).toThrow(/driver holds control/);
  });

  test("no reconnect for another issuer, a live socket, a revoked writer or a stop", () => {
    const held = (setup: (gate: WriterGate) => void) => {
      const gate = new WriterGate();
      const old: Writer = { kind: "driver", id: "grant-a", issuer: "session-1" };
      const drop = gate.addChannel(old.id, () => {});
      const t = gate.enter(old);
      t.wrote();
      t[Symbol.dispose]();
      drop();
      gate.release(old.id);
      setup(gate);
      return gate;
    };
    const fresh: Writer = { kind: "driver", id: "grant-b", issuer: "session-1" };
    expect(() => held(() => {}).enter({ ...fresh, issuer: "session-2" })).toThrow(/holds control \(held\)/);
    expect(() => held(() => {}).enter({ kind: "driver", id: "grant-b" })).toThrow(/holds control \(held\)/);
    const live = new WriterGate();
    live.addChannel("grant-a", () => {});
    live.enter({ kind: "driver", id: "grant-a", issuer: "session-1" }).wrote();
    expect(() => live.enter(fresh)).toThrow(/holds control \(open\)/);
    expect(() => held((g) => g.revoke("grant-a")).enter(fresh)).toThrow(/holds control \(held\)/);
    expect(() => held((g) => g.stop()).enter(fresh)).toThrow(/stopped/);
  });

  test("whoever lent control to a driver takes it back without another review, and from nobody else", () => {
    const gate = new WriterGate();
    const driver = { kind: "driver", id: "grant-a", issuer: "session-1" } as const;
    const ticket = gate.enter(driver);
    ticket.wrote();
    expect(gate.handBack("grant-b")).toBe(false);
    expect(gate.handBack("grant-a")).toBe(true);
    // Its last command is still on its way: it is cut off, and stands in nobody's way.
    expect(ticket.live()).toBe(false);
    expect(() => gate.enter(driver)).toThrow(/revoked/);
    expect(gate.takeBack().interval).toEqual({ writer: "driver", writes: 1, outcome: "returned" });
    gate.enter(AUTOMATION)[Symbol.dispose]();
    ticket[Symbol.dispose]();
    gate.enter({ kind: "human", id: "view-1" }).wrote();
    expect(gate.handBack("view-1")).toBe(false);
    expect(() => gate.takeBack()).toThrow(/interval_held/);
    const stopped = new WriterGate();
    stopped.enter(driver).wrote();
    stopped.stop();
    expect(stopped.handBack("grant-a")).toBe(false);
    expect(() => stopped.takeBack()).toThrow();
  });

  test("a driver that only read closes its interval cleanly when its last socket goes", () => {
    const gate = new WriterGate();
    const drop = gate.addChannel(driver.id, () => {});
    gate.enter(driver)[Symbol.dispose]();
    drop();
    gate.release(driver.id);
    expect(gate.interval).toBeNull();
    gate.enter(AUTOMATION)[Symbol.dispose]();
  });

  test("a failed revocation keeps the writer fenced and automation paused, and can be repeated", () => {
    const gate = new WriterGate();
    let failures = 1;
    gate.addChannel(driver.id, () => {
      if (failures-- > 0) throw new Error("close failed");
    });
    const inFlight = gate.enter(driver);
    inFlight.wrote();
    expect(() => gate.revoke(driver.id)).toThrow("close failed");
    expect(inFlight.live()).toBe(false);
    expect(() => gate.enter(driver)).toThrow(/revoked/);
    expect(() => gate.enter(AUTOMATION)).toThrow();
    expect(gate.paused).toBe(true);
    gate.revoke(driver.id);
    inFlight[Symbol.dispose]();
    expect(gate.paused).toBe(true);
    gate.takeBack({ reviewed: true });
    expect(gate.paused).toBe(false);
  });

  test("stop outranks pause: an in-flight gesture dies at once and nothing resumes alone", () => {
    const gate = new WriterGate();
    gate.pause();
    const gesture = gate.enter(human);
    gesture.wrote();
    expect(gesture.live()).toBe(true);
    gate.stop();
    expect(gesture.live()).toBe(false);
    for (const w of [AUTOMATION, driver, human]) expect(() => gate.enter(w)).toThrow(/stopped/);
    gesture[Symbol.dispose]();
    expect(() => gate.takeBack()).toThrow(/interval_held/);
    gate.takeBack({ reviewed: true });
    gate.enter(AUTOMATION)[Symbol.dispose]();
  });

  test("a person who returns control explicitly needs no review; their old turn is gone", () => {
    const gate = new WriterGate();
    gate.pause();
    const before = gate.turn;
    expect(() => gate.enter(driver)).toThrow(/paused for a person/);
    expect(() => gate.enter(AUTOMATION)).toThrow(/paused/);
    const t = gate.enter(human);
    t.wrote();
    t[Symbol.dispose]();
    expect(gate.finish(human.id)).toEqual({ writer: "human", writes: 1, outcome: "returned" });
    expect(() => gate.enter(human)).toThrow(/holds control/);
    expect(gate.paused).toBe(true);
    expect(gate.takeBack().interval).toEqual({ writer: "human", writes: 1, outcome: "returned" });
    expect(() => gate.enter(AUTOMATION, before)).toThrow(/stale/);
    gate.enter(AUTOMATION, gate.turn)[Symbol.dispose]();
  });

  test("after stop, the person's own return is refused and only a reviewed resume continues", () => {
    const gate = new WriterGate();
    gate.addChannel(human.id, () => {});
    const t = gate.enter(human);
    t.wrote();
    t[Symbol.dispose]();
    gate.stop();
    expect(() => gate.finish(human.id)).toThrow(/stopped/);
    expect(() => gate.takeBack()).toThrow(/interval_held/);
    expect(() => gate.enter(AUTOMATION)).toThrow(/stopped/);
    expect(gate.takeBack({ reviewed: true }).interval?.outcome).toBe("held");
    // With no interval at all, a stop still needs the review.
    gate.stop();
    expect(() => gate.takeBack()).toThrow(/stopped/);
    gate.takeBack({ reviewed: true });
    gate.enter(AUTOMATION)[Symbol.dispose]();
  });

  test("a held or revoked interval cannot be relabelled returned by its own token", () => {
    const gate = new WriterGate();
    const drop = gate.addChannel(human.id, () => {});
    const t = gate.enter(human);
    t.wrote();
    t[Symbol.dispose]();
    drop();
    gate.release(human.id);
    expect(gate.interval?.state).toBe("held");
    expect(() => gate.finish(human.id)).toThrow(/interval_held/);
    const d = new WriterGate();
    const dt = d.enter(driver);
    dt.wrote();
    dt[Symbol.dispose]();
    d.revoke(driver.id);
    expect(() => d.finish(driver.id)).toThrow(/interval_held/);
  });

  test("a bound ticket refuses every later step once fenced, across awaits", async () => {
    const gate = new WriterGate();
    const t = gate.enter(driver);
    const steps: string[] = [];
    const step = (name: string) => {
      assertBoundWriterLive(name);
      steps.push(name);
    };
    const run = t.run(async () => {
      step("first");
      await Bun.sleep(5);
      step("second");
    });
    gate.stop();
    await expect(run).rejects.toMatchObject({ reason: "controller_busy" });
    expect(steps).toEqual(["first"]);
    expect(() => step("unbound")).not.toThrow();
    t[Symbol.dispose]();
  });

  test("cancelling a pause after the person wrote does not resume automation", () => {
    const gate = new WriterGate();
    gate.pause();
    const t = gate.enter(human);
    t.wrote();
    t[Symbol.dispose]();
    gate.cancelPause();
    expect(gate.paused).toBe(true);
    expect(gate.interval?.state).toBe("held");
    const quiet = new WriterGate();
    quiet.pause();
    quiet.cancelPause();
    expect(quiet.paused).toBe(false);
  });
});
