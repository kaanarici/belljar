// SPDX-License-Identifier: Apache-2.0
// In one's own program, too, the machine decides how many sessions there can be, and says why there are no more.
import { afterEach, expect, test } from "bun:test";
import type { Host } from "@belljar/contracts";
import { type BelljarBrowser, createBrowser, LeaseRefusedError, SessionClosedError } from "../src/index.ts";

let browser: BelljarBrowser | undefined;
afterEach(async () => {
  await browser?.close();
  browser = undefined;
});

/** A machine with room for as many as the test says. */
const machine = () => {
  const reading = { cores: 4, memoryMiB: 16_000, availableMiB: 12_000, cpuPressure: 0 };
  const host: Host = {
    read: () => ({ ...reading }),
    memoryOf: (pids) => new Map(pids.map((pid) => [pid, 300])),
  };
  return { reading, host };
};
const open = (waitMs?: number) => (browser as BelljarBrowser).open({ allow: [], waitMs });

test("a script with one session starts one browser, and who says how many has them ready", async () => {
  browser = createBrowser({ admission: { host: machine().host } });
  await open();
  await Bun.sleep(300);
  expect(browser.liveTrackedPids).toHaveLength(1);
  await browser.warmup(1);
  const { readiness } = await open();
  expect(readiness.bootMode).toBe("warm_pool");
}, 30_000);

test("there can be more than eight, or as many as were asked for at most", async () => {
  browser = createBrowser({ admission: { host: machine().host, sessionMemoryMiB: 300 }, maxConcurrent: 9 });
  for (let i = 0; i < 9; i++) await open(5_000);
  const error = await open().catch((refusal: unknown) => refusal);
  expect(error).toBeInstanceOf(LeaseRefusedError);
  expect(error).toMatchObject({ reason: "max_active_slots_reached" });
  expect(String(error)).toContain("maxConcurrent");
}, 60_000);

test("without room it says so, and a session that has to go for it says that, not that Chrome crashed", async () => {
  const { reading, host } = machine();
  browser = createBrowser({ admission: { host } });
  const session = await open();
  reading.availableMiB = 1_500;
  await Bun.sleep(300);
  expect(String(await open().catch((refusal: unknown) => refusal))).toMatch(
    /host_memory_ceiling\. The machine has too little free memory .*`waitMs`/,
  );
  reading.availableMiB = 300;
  const over = async () => session.snapshot().then(undefined, (error: unknown) => error);
  let error = await over();
  for (let i = 0; i < 40 && !(error instanceof SessionClosedError); i++) {
    await Bun.sleep(100);
    error = await over();
  }
  expect(error).toMatchObject({ reason: "host_memory_exhausted" });
  expect(String(error)).toContain("The machine ran out of memory");
}, 30_000);
