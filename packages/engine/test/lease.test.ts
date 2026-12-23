// SPDX-License-Identifier: Apache-2.0
// What holds for every browser that is lent out, whatever kind it is.
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { availableParallelism } from "node:os";
import {
  IncompleteCloseError,
  LeaseExpiredError,
  LeaseRefusedError,
  type RetirementReason,
  WIRE_LIMITS,
} from "@belljar/contracts";
import type { LeaseSpec } from "../src/lease.ts";
import { FakeBrowsers } from "./fake-browsers.ts";
import { until } from "./fake-chrome.ts";

const spec = (more: Partial<LeaseSpec> = {}): LeaseSpec => ({
  principalId: "p",
  renderProfile: { mode: "headless-new", locale: "en-US" },
  egressPolicy: {},
  deadlineMs: Date.now() + 60_000,
  ...more,
});
const inLocale = (locale: string) => spec({ renderProfile: { mode: "headless-new", locale } });
const stuck = () => Promise.reject(new Error("stuck"));
const hold = () => Promise.withResolvers<void>();
const used = (browsers: FakeBrowsers) => browsers.capacity().activeSlots;
const waiting = (browsers: FakeBrowsers) => browsers.capacity().warmSlots;

describe("a lease", () => {
  test("starts by itself, is bound once, and says how it went", async () => {
    await using browsers = new FakeBrowsers();
    const lease = browsers.acquire(spec(), "request-1");
    expect(lease.generation).toBe(1);
    const { lease: ready, receipt, control } = await lease.ready;
    expect(ready).toMatchObject({ requestId: "request-1", generation: 2, state: "leased" });
    expect(receipt).toMatchObject({ bootMode: "cold_spawn", generation: 2, engineDigest: "digest" });
    expect(control.capability).toBe("full");
    expect((await lease.ready).control).toBe(control);
  });

  test("ends once, for the first reason given, however often it is asked for", async () => {
    await using browsers = new FakeBrowsers();
    const lease = browsers.acquire(spec());
    const { control } = await lease.ready;
    const reasons: RetirementReason[] = ["completed", "client_ended", "pool_shutdown"];
    const receipts = await Promise.all(reasons.map((reason) => lease.end(reason)));
    expect(receipts.map(({ reason, idempotentReplay }) => [reason, idempotentReplay])).toEqual([
      ["completed", false],
      ["completed", true],
      ["completed", true],
    ]);
    expect(browsers.calls.end).toBe(1);
    expect(await lease.gone).toMatchObject({ reason: "completed", outcome: "ok", generation: 2 });
    expect(used(browsers)).toBe(0);
    expect(() => lease.assertActive()).toThrow(LeaseExpiredError);
    await expect(control.queryText("h1")).rejects.toThrow();
  });

  test("can be ended while its browser starts, and never becomes ready", async () => {
    await using browsers = new FakeBrowsers();
    const gate = hold();
    browsers.before.ready = () => gate.promise;
    const lease = browsers.acquire(spec());
    const ending = lease.end("client_ended");
    gate.resolve();
    await expect(lease.ready).rejects.toThrow(LeaseExpiredError);
    expect((await ending).reason).toBe("client_ended");
    expect(used(browsers)).toBe(0);
  });

  test("is over when its time is up, whether its browser is ready or not", async () => {
    await using browsers = new FakeBrowsers();
    const ready = browsers.acquire(spec({ deadlineMs: Date.now() + 40 }));
    await ready.ready;
    browsers.before.ready = () => Bun.sleep(80);
    const starting = browsers.acquire(spec({ deadlineMs: Date.now() + 40 }));
    for (const lease of [ready, starting])
      expect(await lease.gone).toMatchObject({ reason: "deadline_expired", outcome: "lease_expired" });
    await expect(starting.ready).rejects.toThrow(LeaseExpiredError);
    expect(used(browsers)).toBe(0);
    expect(() => browsers.acquire(spec({ deadlineMs: Date.now() - 1 }))).toThrow("deadline_already_expired");
  });

  test("lasts longer for a review, but never longer than an operator allows, and says how long that is", async () => {
    await using browsers = new FakeBrowsers({ maxConcurrent: 2 });
    const minute = 60_000;
    const open = () => {
      const lease = browsers.acquire(spec({ deadlineMs: Date.now() + minute }));
      return { lease, at: lease.acquiredAtMs };
    };
    const limited = open();
    const { control, lease: known } = await limited.lease.ready;
    limited.lease.extendForReview(limited.at + 10 * minute, 10 * minute);
    for (const { deadlineMs } of [limited.lease.spec, known, control.options])
      expect(deadlineMs).toBe(limited.at + 10 * minute);
    // It never gets shorter.
    limited.lease.extendForReview(limited.at + 2 * minute);
    expect(limited.lease.spec.deadlineMs).toBe(limited.at + 10 * minute);
    expect(() => limited.lease.extendForReview(limited.at + 10 * minute + 1, 10 * minute)).toThrow(
      "at most 10 minutes",
    );
    const usual = open();
    const most = WIRE_LIMITS.MAX_TTL_MS + minute;
    usual.lease.extendForReview(usual.at + most, WIRE_LIMITS.MAX_TTL_MS);
    expect(usual.lease.spec.deadlineMs).toBe(usual.at + most);
    expect(() => usual.lease.extendForReview(usual.at + most + 1, WIRE_LIMITS.MAX_TTL_MS)).toThrow(
      "at most 24 hours and 1 minute",
    );
    for (const ms of [Number.NaN, Number.POSITIVE_INFINITY, 0])
      expect(() => usual.lease.extendForReview(ms)).toThrow("positive finite");
    await usual.lease.end("completed");
    expect(() => usual.lease.extendForReview(Date.now() + 40 * minute)).toThrow(LeaseExpiredError);
  });

  test("that got more time ends when that is up", async () => {
    await using browsers = new FakeBrowsers();
    const lease = browsers.acquire(spec({ deadlineMs: Date.now() + 40 }));
    await lease.ready;
    lease.extendForReview(Date.now() + 200);
    await Bun.sleep(100);
    expect(lease.retirement).toBeUndefined();
    expect(await lease.gone).toMatchObject({ reason: "deadline_expired" });
  });

  test("whose browser does not start gives its place back", async () => {
    await using browsers = new FakeBrowsers();
    browsers.before.ready = () => Promise.reject(new Error("no chrome"));
    const lease = browsers.acquire(spec());
    await expect(lease.ready).rejects.toThrow("no chrome");
    expect((await lease.gone).reason).toBe("engine_crash");
    expect([used(browsers), browsers.calls.end]).toEqual([0, 1]);
  });

  test("keeps its place until its browser is gone, and tries that again by itself", async () => {
    await using browsers = new FakeBrowsers({ maxConcurrent: 1 });
    const lease = browsers.acquire(spec());
    await lease.ready;
    browsers.before.end = stuck;
    await expect(lease.end("completed")).rejects.toThrow("stuck");
    expect(lease.retirement).toBeUndefined();
    expect(() => browsers.acquire(spec())).toThrow(LeaseRefusedError);
    browsers.before.end = async () => {};
    // Nobody asks again.
    expect((await lease.gone).reason).toBe("completed");
    expect(browsers.calls.end).toBe(2);
    expect(browsers.acquire(spec()).generation).toBe(1);
  });

  test("an end that failed can be asked for again at once", async () => {
    await using browsers = new FakeBrowsers();
    const lease = browsers.acquire(spec());
    await lease.ready;
    browsers.before.end = stuck;
    await expect(lease.end("completed")).rejects.toThrow("stuck");
    browsers.before.end = async () => {};
    const askedAt = performance.now();
    expect((await lease.end("client_ended")).reason).toBe("completed");
    expect(performance.now() - askedAt).toBeLessThan(100);
  });

  test("that is cut off does nothing more, and still has to be ended", async () => {
    await using browsers = new FakeBrowsers();
    const lease = browsers.acquire(spec());
    const { control } = await lease.ready;
    await lease.cut();
    await expect(control.queryText("h1")).rejects.toThrow(LeaseExpiredError);
    expect(used(browsers)).toBe(1);
    const { revokedAtMs, reapedAtMs } = await lease.end("completed");
    expect(revokedAtMs).toBeLessThanOrEqual(reapedAtMs);
  });

  test("that nobody ends after it was cut off still ends when its time is up", async () => {
    await using browsers = new FakeBrowsers();
    const lease = browsers.acquire(spec({ deadlineMs: Date.now() + 40 }));
    await lease.ready;
    await lease.cut();
    expect((await lease.gone).reason).toBe("deadline_expired");
  });

  test("ends once nobody has used it for a while, and not while somebody does", async () => {
    process.env.BELLJAR_TEST_IDLE_MS = "60";
    try {
      await using browsers = new FakeBrowsers();
      const [unused, called, held] = [spec(), spec(), spec()].map((one) => browsers.acquire(one));
      const leave = [held?.use(), held?.use()];
      const until = Date.now() + 200;
      while (Date.now() < until) {
        called?.use()();
        await Bun.sleep(15);
      }
      expect(unused?.retirement).toMatchObject({ reason: "idle_expired", outcome: "lease_expired" });
      expect(unused?.endedBy).toBe("idle_expired");
      expect([called?.retirement, held?.retirement]).toEqual([undefined, undefined]);
      // Leaving twice does not count for two.
      leave[0]?.();
      leave[0]?.();
      await Bun.sleep(120);
      expect(held?.retirement).toBeUndefined();
      const leftAtMs = Date.now();
      leave[1]?.();
      const { revokedAtMs, reason } = (await held?.gone) ?? {};
      expect(reason).toBe("idle_expired");
      expect((revokedAtMs ?? 0) - leftAtMs).toBeGreaterThanOrEqual(55);
      expect((await called?.gone)?.reason).toBe("idle_expired");
      expect(used(browsers)).toBe(0);
    } finally {
      delete process.env.BELLJAR_TEST_IDLE_MS;
    }
  });

  test("an owner with more to do hears of the deadline instead", async () => {
    await using browsers = new FakeBrowsers();
    const lease = browsers.acquire(spec({ deadlineMs: Date.now() + 30 }));
    const heard = hold();
    lease.onExpire = async () => heard.resolve();
    await heard.promise;
    expect(lease.retirement).toBeUndefined();
    expect((await lease.end("deadline_expired")).outcome).toBe("lease_expired");
  });
});

describe("room on the host", () => {
  test("is counted for browsers in use and those that wait", async () => {
    // Half a GB of it is kept free.
    const host = {
      read: () => ({ cores: 8, memoryMiB: 2_000, availableMiB: 2_000, cpuPressure: 0 }),
      memoryOf: () => new Map<number, number>(),
    };
    await using browsers = new FakeBrowsers({ admission: { host, sessionMemoryMiB: 400 } });
    await browsers.warm(5);
    // Not a failure: there is no more room.
    expect(waiting(browsers)).toBe(3);
    const refused = () => {
      try {
        browsers.acquire(inLocale("de-DE"));
      } catch (error) {
        return (error as LeaseRefusedError).reason;
      }
    };
    expect(refused()).toBe("host_memory_ceiling");
    // One that waits has its room already.
    const lease = browsers.acquire(spec());
    expect([used(browsers), waiting(browsers)]).toEqual([1, 2]);
    expect(browsers.capacity()).toMatchObject({ refusing: "host_memory_ceiling", maxActiveSlots: 3 });
    await lease.end("completed");
    expect(browsers.capacity().refusing).toBeUndefined();
    expect(browsers.acquire(inLocale("de-DE")).generation).toBe(1);
  });

  test("a full provider says when to ask again", async () => {
    await using browsers = new FakeBrowsers({ maxConcurrent: 1 });
    browsers.acquire(spec());
    expect(() => browsers.acquire(spec())).toThrow(
      expect.objectContaining({ reason: "max_active_slots_reached", retryAfterMs: expect.any(Number) }),
    );
  });
});

describe("browsers that wait", () => {
  test("serve leases of their kind, and are replaced", async () => {
    await using browsers = new FakeBrowsers({ warmPoolSize: 2 });
    await browsers.warm();
    expect([waiting(browsers), browsers.calls.start]).toEqual([2, 2]);
    const other = browsers.acquire(inLocale("de-DE"));
    expect((await other.ready).receipt.bootMode).toBe("cold_spawn");
    const lease = browsers.acquire(spec());
    expect((await lease.ready).receipt.bootMode).toBe("warm_pool");
    await until(() => waiting(browsers) === 4, "two of each kind");
    expect(browsers.calls.start).toBe(6);
  });

  test("start a few at a time, and never more than asked for", async () => {
    await using browsers = new FakeBrowsers();
    const atOnce = Math.max(2, Math.floor(availableParallelism() / 2));
    const many = atOnce + 2;
    let starting = 0;
    let most = 0;
    browsers.before.ready = async () => {
      most = Math.max(most, ++starting);
      await Bun.sleep(5);
      starting -= 1;
    };
    await Promise.all([browsers.warm(many), browsers.warm(3), browsers.warm(many)]);
    expect([waiting(browsers), browsers.calls.start, most]).toEqual([many, many, atOnce]);
  });

  test("are not lent out once they died", async () => {
    await using browsers = new FakeBrowsers({ warmPoolSize: 1 });
    await browsers.warm();
    const [dead] = browsers.machines;
    if (dead) dead.isAlive = false;
    const lease = browsers.acquire(spec());
    expect((await lease.ready).receipt.bootMode).toBe("cold_spawn");
    expect(lease.machine).not.toBe(dead as never);
    await until(() => dead?.isGone === true, "the dead one is taken down");
  });

  test("that do not start are taken down, and whoever waits for them is told", async () => {
    await using browsers = new FakeBrowsers();
    browsers.before.ready = () => Promise.reject(new Error("no chrome"));
    await expect(browsers.warm(1)).rejects.toThrow("no chrome");
    expect([waiting(browsers), browsers.machines.length]).toEqual([0, 0]);
  });

  test("are not replaced any more once told so", async () => {
    await using browsers = new FakeBrowsers({ warmPoolSize: 1 });
    await browsers.warm();
    browsers.stopRefill();
    expect(browsers.capacity().state).toBe("draining");
    await browsers.acquire(spec()).ready;
    await Bun.sleep(10);
    expect([waiting(browsers), browsers.calls.start]).toEqual([0, 1]);
  });
});

describe("browsers ahead of demand", () => {
  /** A machine with all the room in the world, unless the test takes it away. */
  const roomy = () => ({
    availableMiB: 90_000,
    cpuPressure: 0,
    read() {
      const { availableMiB, cpuPressure } = this;
      return { cores: 100, memoryMiB: 100_000, availableMiB, cpuPressure };
    },
    memoryOf: () => new Map<number, number>(),
  });
  const onDemand = (host = roomy()) =>
    new FakeBrowsers({ warmPoolSize: "demand", maxConcurrent: undefined, admission: { host } });
  afterEach(() => {
    setSystemTime();
  });
  const later = (ms: number) => setSystemTime(new Date(Date.now() + ms));
  const use = async (browsers: FakeBrowsers, locale = "en-US") => {
    const lease = browsers.acquire(inLocale(locale));
    const { receipt } = await lease.ready;
    await lease.end("completed");
    return receipt.bootMode;
  };

  test("one is ready while sessions keep coming, two in a rush, and none once they stop", async () => {
    await using browsers = onDemand();
    expect(await use(browsers)).toBe("cold_spawn");
    await Bun.sleep(20);
    // One session says nothing about the next.
    expect(waiting(browsers)).toBe(0);
    later(50_000);
    expect(await use(browsers)).toBe("cold_spawn");
    await until(() => waiting(browsers) === 1, "one that waits");
    expect(await use(browsers)).toBe("warm_pool");
    await until(() => waiting(browsers) === 1, "the next one");
    expect(await use(browsers)).toBe("warm_pool");
    await until(() => waiting(browsers) === 2, "two in a rush");
    later(20_000);
    await until(() => waiting(browsers) === 1, "one again");
    later(61_000);
    await until(() => browsers.machines.length === 0, "none that nobody will need");
  });

  test("the next one starts when a session is over or has settled in, not while it has just come", async () => {
    await using browsers = onDemand();
    await use(browsers);
    later(20_000);
    const quick = browsers.acquire(spec());
    await quick.ready;
    await Bun.sleep(20);
    expect(browsers.calls.start).toBe(2);
    await quick.end("completed");
    await until(() => waiting(browsers) === 1, "one after it");
    later(20_000);
    await browsers.acquire(spec()).ready;
    await Bun.sleep(20);
    expect([waiting(browsers), browsers.calls.start]).toEqual([0, 3]);
    later(1_000);
    await until(() => waiting(browsers) === 1, "one beside it");
  });

  test("sessions that come minutes apart cost no browser that nobody uses", async () => {
    await using browsers = onDemand();
    for (let i = 0; i < 4; i++) {
      expect(await use(browsers)).toBe("cold_spawn");
      later(61_000);
    }
    await Bun.sleep(20);
    expect(browsers.calls.start).toBe(4);
  });

  test("are not started on a busy machine, and make way for a session that needs the memory", async () => {
    const host = roomy();
    host.cpuPressure = 0.4;
    await using browsers = onDemand(host);
    await use(browsers);
    await use(browsers);
    await Bun.sleep(20);
    expect(browsers.calls.start).toBe(2);
    host.cpuPressure = 0;
    later(1_000);
    await until(() => waiting(browsers) === 1, "one once there is time");
    host.availableMiB = 5_000;
    later(1_000);
    const refused = () => browsers.acquire(inLocale("de-DE"));
    expect(refused).toThrow("host_memory_ceiling");
    await until(() => browsers.machines.length === 0, "it made way");
  });

  test("are never more than two, however many kinds are asked for, and serve the latest kinds", async () => {
    await using browsers = onDemand();
    for (const locale of ["de-DE", "fr-FR", "en-US"]) for (let i = 0; i < 3; i++) await use(browsers, locale);
    await until(() => waiting(browsers) === 2, "two of all kinds");
    await Bun.sleep(1_100);
    expect(browsers.machines.length).toBe(2);
    expect(await use(browsers, "en-US")).toBe("warm_pool");
  });

  test("one that has to go for want of memory is not lent out meanwhile", async () => {
    const host = roomy();
    await using browsers = onDemand(host);
    await use(browsers);
    await use(browsers);
    await until(() => waiting(browsers) === 1, "one that waits");
    const [spare] = browsers.machines;
    const gate = hold();
    browsers.before.end = () => gate.promise;
    host.availableMiB = 100;
    await until(() => browsers.calls.end === 3, "it is told to go");
    host.availableMiB = 90_000;
    later(1_000);
    expect(browsers.acquire(spec()).machine).not.toBe(spare as never);
    gate.resolve();
  });

  test("go with the provider, also those that still start", async () => {
    const browsers = onDemand();
    await use(browsers);
    browsers.before.ready = () => Bun.sleep(20);
    await use(browsers);
    await until(() => browsers.calls.start === 3, "one that starts");
    await browsers.close();
    expect(browsers.machines).toEqual([]);
  });
});

describe("closing", () => {
  test("ends every lease and takes down what waits or starts", async () => {
    const browsers = new FakeBrowsers({ warmPoolSize: 1 });
    await browsers.warm();
    const lease = browsers.acquire(spec());
    await lease.ready;
    browsers.before.ready = () => Bun.sleep(20);
    const starting = browsers.acquire(inLocale("de-DE"));
    starting.ready.catch(() => {});
    await Promise.all([browsers.close(), browsers.close()]);
    expect(browsers.machines).toEqual([]);
    for (const { retirement } of [lease, starting]) expect(retirement?.reason).toBe("pool_shutdown");
    expect(() => browsers.acquire(spec())).toThrow("provider_closed");
  });

  test("says when a browser would not go, and can be asked again", async () => {
    const browsers = new FakeBrowsers();
    await browsers.warm(1);
    await browsers.acquire(inLocale("de-DE")).ready;
    browsers.before.end = stuck;
    await expect(browsers.close()).rejects.toThrow(IncompleteCloseError);
    expect(browsers.machines).toHaveLength(2);
    browsers.before.end = async () => {};
    await browsers.close();
    expect(browsers.machines).toEqual([]);
    expect([used(browsers), waiting(browsers)]).toEqual([0, 0]);
  });
});
