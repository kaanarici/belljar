// SPDX-License-Identifier: Apache-2.0
// Who is let in, when they may start, and who has to go, on a machine that says what the test wants.
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { availableParallelism } from "node:os";
import { HostAdmission, type HostAdmissionOptions, type Place } from "../src/admission.ts";

const AT_ONCE = Math.max(2, Math.floor(availableParallelism() / 2));

/** 10 GB, of which 1 GB is kept free. */
class FakeHost {
  cores = 100;
  availableMiB = 10_000;
  cpuPressure = 0;
  readonly used = new Map<number, number>();
  read = () => ({
    cores: this.cores,
    memoryMiB: 10_000,
    availableMiB: this.availableMiB,
    cpuPressure: this.cpuPressure,
  });
  memoryOf = (pids: readonly number[]) => new Map(pids.map((pid) => [pid, this.used.get(pid) ?? 0]));
}

const later = (ms = 1_001) => setSystemTime(new Date(Date.now() + ms));
afterEach(() => {
  setSystemTime();
});

function machine(options: HostAdmissionOptions = {}, maxSessions?: number) {
  const host = new FakeHost();
  const admission = new HostAdmission({ host, ...options }, maxSessions);
  let pids = 0;
  /** One more session, or why not. It starts at once unless told otherwise. */
  const open = (usedMiB?: number, isUp = true) => {
    const place = admission.enter("active");
    if ("reason" in place) return place.reason;
    const pid = ++pids;
    place.pid = () => pid;
    if (usedMiB !== undefined) host.used.set(pid, usedMiB);
    if (isUp) place.started();
    return place;
  };
  /** Opens until one is refused. */
  const fill = (usedMiB?: number) => {
    const places: Place[] = [];
    for (let next = open(usedMiB); ; next = open(usedMiB)) {
      if (typeof next === "string") return { places, reason: next };
      places.push(next);
    }
  };
  return { host, admission, open, fill };
}

describe("memory", () => {
  test("counts for a session that just started what it may come to use", () => {
    const { admission, fill, host } = machine();
    // Nothing is used yet, and still only as many are let in as could all be heavy: 9,000 / 1,200.
    expect(admission.capacity().refusing).toBeUndefined();
    const { places, reason } = fill(200);
    expect([places.length, reason]).toEqual([7, "host_memory_ceiling"]);
    expect(admission.capacity()).toMatchObject({
      refusing: "host_memory_ceiling",
      activeSlots: 7,
      maxActiveSlots: 7,
      memory: { availableMiB: 10_000, reserveMiB: 1_000, growthMiB: 7 * 1_200, perSessionMiB: 1_200 },
    });
    // Once they have shown that they are light, each of them vouches for another one.
    host.availableMiB = 10_000 - 7 * 200;
    later(5_001);
    expect(admission.capacity()).toMatchObject({ memory: { growthMiB: 0, perSessionMiB: 256 } });
    expect(admission.capacity().refusing).toBeUndefined();
    expect(fill(200).places.length).toBe(7 + 4);
  });

  test("is enough for the first session on a small machine, and on one that is nearly full", () => {
    const small = machine();
    // A server with 2 GB, of which its system uses some.
    small.host.read = () => ({ cores: 2, memoryMiB: 1_960, availableMiB: 1_600, cpuPressure: 1 });
    expect(small.admission.capacity()).toMatchObject({ maxActiveSlots: 1 });
    expect(small.admission.capacity().refusing).toBeUndefined();
    expect(small.fill()).toMatchObject({ places: { length: 1 }, reason: "host_memory_ceiling" });

    const busy = machine();
    busy.host.availableMiB = 900;
    expect(busy.fill().places.length).toBe(1);
    // It would be ended at once.
    const full = machine();
    full.host.availableMiB = 700;
    expect(full.open()).toBe("host_memory_ceiling");
  });

  test("something else that takes it leaves less for sessions", () => {
    const { host, fill } = machine();
    host.availableMiB = 3_500;
    expect(fill()).toMatchObject({ places: { length: 2 }, reason: "host_memory_ceiling" });
  });

  test("learns from heavy sessions, also once they have ended", () => {
    const { host, admission, open, fill } = machine();
    const heavy = [open(2_000), open(2_000)];
    host.availableMiB = 7_000;
    later();
    admission.capacity();
    later(5_000);
    expect(admission.capacity().memory).toMatchObject({ perSessionMiB: 2_000, sessionsMiB: 4_000 });
    expect(fill().places.length).toBe(3);
    for (const place of heavy) if (typeof place !== "string") place.release();
    expect(admission.capacity().memory?.perSessionMiB).toBe(2_000);
  });

  test("that cannot be read lets nobody in, and once it could, ends nobody", async () => {
    const { host, admission, open } = machine();
    const { read } = host;
    host.read = () => {
      throw new Error("EMFILE");
    };
    expect(open()).toBe("host_memory_ceiling");
    host.read = read;
    later();
    const place = open(400);
    if (typeof place === "string") throw new Error(place);
    let isEnded = false;
    place.evict = async () => {
      isEnded = true;
    };
    host.read = () => {
      throw new Error("EMFILE");
    };
    await Bun.sleep(600);
    expect([isEnded, admission.capacity().memory?.availableMiB]).toEqual([false, 10_000]);
  });

  test("a session between two heavy pages will need as much again", () => {
    const { host, admission, open } = machine();
    open(2_000);
    admission.capacity();
    later(5_001);
    admission.capacity();
    host.used.set(1, 300);
    later();
    expect(admission.capacity().memory).toMatchObject({ sessionsMiB: 300, growthMiB: 1_700 });
  });

  test("has a limit the operator can set", () => {
    const { places, reason } = machine({ maxMemoryMiB: 3_000 }).fill();
    expect([places.length, reason]).toEqual([2, "host_memory_ceiling"]);
    // Sessions that may come to need a known amount are counted with it, whatever they use now.
    expect(machine({ sessionMemoryMiB: 3_000 }).fill(100).places.length).toBe(3);
    expect(machine({}, 2).fill().reason).toBe("max_active_slots_reached");
    expect(() => machine({ maxMemoryMiB: 0 })).toThrow("admission.maxMemoryMiB");
  });

  test("that runs out ends the largest session first, and no more than it takes", async () => {
    const { host, open } = machine({ sessionMemoryMiB: 1 });
    host.availableMiB = 1_300;
    const ended: string[] = [];
    let freed = 0;
    for (const [name, usedMiB] of Object.entries({ small: 300, large: 4_000, middle: 900 })) {
      const place = open(usedMiB);
      if (typeof place === "string") throw new Error(place);
      place.evict = async () => {
        ended.push(name);
        host.availableMiB += freed;
        place.release();
      };
    }
    // Less than the reserve: nobody more is let in, and nobody has to go.
    for (const availableMiB of [1_150, 1_000, 875, 775, 700, 640]) {
      await Bun.sleep(300);
      host.availableMiB = availableMiB;
    }
    await Bun.sleep(300);
    expect([open(), ended]).toEqual(["host_memory_ceiling", []]);
    freed = 250;
    host.availableMiB = 200;
    await Bun.sleep(900);
    expect(ended).toEqual(["large", "middle"]);
  });

  /** Who is ended first, of sessions of these customers and sizes, once so much is left. */
  async function firstToGo(sessions: readonly [customer: string, usedMiB: number][], availableMiB = 400) {
    const { host, open } = machine({ sessionMemoryMiB: 1 });
    const ended: string[] = [];
    const places = sessions.map(([customer, usedMiB]) => {
      const place = open(usedMiB);
      if (typeof place === "string") throw new Error(place);
      place.customer = customer;
      place.evict = async () => ended.push(`${customer} ${usedMiB}`);
      return place;
    });
    await Bun.sleep(300);
    host.availableMiB = availableMiB;
    await Bun.sleep(600);
    for (const place of places) place.release();
    return ended;
  }
  const many = (customer: string, count: number, usedMiB: number) =>
    Array.from({ length: count }, () => [customer, usedMiB] as [string, number]);

  test.each([
    ["one session that is the largest is spared", [...many("many", 20, 500), ["one", 700]], "many 500"],
    [
      "idle customers beside them change nothing",
      [...many("many", 6, 500), ["one", 1_300], ["c", 5], ["d", 5]],
      "many 500",
    ],
    ["many small ones do not hide who uses the most", [...many("many", 60, 60), ["one", 3_000]], "many 60"],
    ["one huge page goes before a few light ones", [...many("many", 6, 150), ["one", 4_000]], "one 4000"],
    [
      "a customer alone loses its largest",
      [
        ["x", 100],
        ["x", 900],
        ["x", 300],
      ],
      "x 900",
    ],
  ] as [string, [string, number][], string][])(
    "that runs out costs whoever uses the most: %s",
    async (_, sessions, first) => {
      expect(await firstToGo(sessions)).toEqual([first]);
    },
  );

  test("that falls fast costs nobody whose session does not grow", async () => {
    // Others take it, each a little, and there is still some left.
    expect(await firstToGo([...many("many", 6, 900), ["one", 2_000]], 3_000)).toEqual([]);
  });

  test("that runs out ends a browser that waits before any session", async () => {
    const { host, admission, open } = machine({ sessionMemoryMiB: 1 });
    const ended: string[] = [];
    const session = open(3_000);
    const spare = admission.enterSpare();
    if (typeof session === "string" || "reason" in spare) throw new Error("no room");
    session.evict = async () => ended.push("session");
    spare.evict = async () => ended.push("spare");
    spare.pid = () => 99;
    host.used.set(99, 100);
    spare.started();
    spare.wait();
    host.availableMiB = 100;
    await Bun.sleep(600);
    expect(ended).toEqual(["spare"]);
    spare.release();
    session.release();
  });

  test("that one session takes so fast that nothing will be left does not wait for that", async () => {
    const { host, open } = machine();
    const place = open(900);
    if (typeof place === "string") throw new Error(place);
    let isEnded = false;
    place.evict = async () => {
      isEnded = true;
      place.release();
    };
    await Bun.sleep(300);
    // A heavy page loads: that will stop.
    host.availableMiB = 3_000;
    await Bun.sleep(400);
    expect(isEnded).toBe(false);
    host.used.set(1, 2_500);
    host.availableMiB = 1_400;
    await Bun.sleep(400);
    expect(isEnded).toBe(true);
  });
});

test("busy processors keep others out, but never the first few", () => {
  const { host, admission, open, fill } = machine({ sessionMemoryMiB: 1 });
  host.cores = 4;
  host.cpuPressure = 0.9;
  expect(fill()).toMatchObject({ places: { length: 8 }, reason: "host_cpu_ceiling" });
  expect(admission.capacity()).toMatchObject({
    refusing: "host_cpu_ceiling",
    cpuPressure: 0.9,
    maxActiveSlots: 8,
  });
  host.cpuPressure = 0.1;
  later(2_001);
  expect(typeof open()).toBe("object");
});

describe("starts", () => {
  test("come a few at a time, in order, and those somebody waits for come first", async () => {
    const { admission, open } = machine({ sessionMemoryMiB: 1 });
    const begun: string[] = [];
    const watch = (name: string, place: Place | string) => {
      if (typeof place === "string") throw new Error(place);
      void place.turn.then(() => begun.push(name));
      return place;
    };
    const first = Array.from({ length: AT_ONCE }, (_, i) => watch(`first ${i}`, open(undefined, false)));
    const ahead = admission.enter("starting");
    if ("reason" in ahead) throw new Error(ahead.reason);
    watch("ahead of demand", ahead);
    const second = watch("second", open(undefined, false));
    await Bun.sleep(1);
    expect(begun.length).toBe(AT_ONCE);
    expect(admission.capacity().startingSlots).toBe(AT_ONCE + 2);
    expect([first[0]?.startsInMs(), second.startsInMs()]).toEqual([0, 1_000]);
    later(700);
    first[0]?.started();
    await Bun.sleep(1);
    expect(begun.at(-1)).toBe("second");
    expect(second.queuedMs()).toBeGreaterThanOrEqual(700);
    // One that is called off makes room as well.
    first[1]?.release();
    await Bun.sleep(1);
    expect(begun.at(-1)).toBe("ahead of demand");
  });

  test("beyond one for each core have to show first how busy they are, and others are told how long", () => {
    const { host, admission, open } = machine({ sessionMemoryMiB: 1 });
    host.cores = 4;
    let opened = 0;
    let last = open(0, false);
    for (; typeof last !== "string"; last = open(0, false)) opened += 1;
    expect([opened, last]).toEqual([Math.max(8, AT_ONCE), "too_many_starting"]);
    const { refusing, retryAfterMs } = admission.capacity();
    expect(refusing).toBe("too_many_starting");
    expect(retryAfterMs).toBeWithin(1_000, 2_001);
    later(2_000);
    for (let i = 0; i < AT_ONCE; i++) expect(typeof open(0, false)).toBe("object");
    expect(open(0, false)).toBe("too_many_starting");
  });

  test("of browsers that nobody asked for need time, memory and room that nobody else needs", () => {
    const { host, admission, open } = machine({}, 3);
    const spare = () => {
      const place = admission.enterSpare();
      if ("reason" in place) return place.reason;
      place.release();
      return "ok";
    };
    expect(spare()).toBe("ok");
    host.cpuPressure = 0.3;
    later();
    expect(spare()).toBe("host_cpu_ceiling");
    host.cpuPressure = 0;
    later();
    const starting = open(200, false);
    expect(spare()).toBe("host_cpu_ceiling");
    if (typeof starting !== "string") starting.started();
    expect(spare()).toBe("ok");
    host.availableMiB = 2_000;
    later();
    expect(spare()).toBe("host_memory_ceiling");
    host.availableMiB = 10_000;
    later();
    open(200);
    open(200);
    expect(spare()).toBe("max_active_slots_reached");
    // Where nobody looks at the machine, nobody knows of any to spare.
    expect(new HostAdmission(false, 8).enterSpare()).toMatchObject({ reason: "host_cpu_ceiling" });
  });

  test("one lent out counts as one that has just come", () => {
    const { host, admission, open } = machine({ sessionMemoryMiB: 1 });
    host.cores = 4;
    for (let i = 0; i < 8; i++) open(0);
    const waiting = Array.from({ length: AT_ONCE }, () => admission.enter("starting"));
    later(5_000);
    for (const place of waiting) {
      if ("reason" in place) throw new Error(place.reason);
      place.started();
      place.wait();
      expect(place.lend()).toBeUndefined();
    }
    expect(open(0)).toBe("too_many_starting");
  });

  test("counted as light ones get in at once where they fit, until they show that they are not", () => {
    const small = machine({ lightSessions: 8 });
    Object.assign(small.host, { availableMiB: 3_072, cores: 4 });
    for (let i = 0; i < 8; i++) expect(typeof small.open(0, false)).toBe("object");
    expect(small.open(0, false)).toBe("host_memory_ceiling");
    const full = machine({ lightSessions: 8 });
    Object.assign(full.host, { availableMiB: 1_700, cores: 4 });
    expect(typeof full.open(0, false)).toBe("object");
    expect(typeof full.open(0, false)).toBe("object");
    expect(full.open(0, false)).toBe("host_memory_ceiling");
  });

  test("all wait for their turn where only a number was set", () => {
    const admission = new HostAdmission(false, 100);
    for (let i = 0; i < 100; i++) expect(admission.enter("active")).toHaveProperty("turn");
    expect(admission.enter("active")).toEqual({ reason: "max_active_slots_reached", retryAfterMs: 1_000 });
  });
});
