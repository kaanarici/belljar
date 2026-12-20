// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ProcessStart, readProcessStart } from "../src/owner-process.ts";
import { OwnerRegistry, sameProcess } from "../src/owner-registry.ts";
import { type Bell, serveControl } from "../src/owner-wire.ts";
import type { DaemonWebhooks } from "../src/webhooks.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "owner-liveness-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const BTIME = 1_700_000_000;
const TICKS = 12_345;
const BORN = BTIME * 1000 + TICKS * 10;

/** A fake /proc holding `pid`'s stat line in `state`, or no entry at all. */
function fakeProc(pid: number, state?: string, ticks = TICKS) {
  const proc = join(dir, "proc");
  mkdirSync(join(proc, String(pid)), { recursive: true });
  writeFileSync(join(proc, "stat"), `cpu  1 2 3\nbtime ${BTIME}\n`);
  if (state)
    writeFileSync(
      join(proc, String(pid), "stat"),
      `${pid} (bun) ${state} 1 2 2 0 -1 4194560 10 0 0 0 5 1 0 0 20 0 8 0 ${ticks} 1 2 3\n`,
    );
  return proc;
}

function writeRecord(slot: string, pid: number, startedAtMs = BORN + 200) {
  const record = {
    slot,
    pid,
    leaseId: `lease-${slot}`,
    createKey: `key-${slot}`,
    principalId: "p",
    startedAtMs,
  };
  writeFileSync(join(dir, `${slot}.json`), JSON.stringify(record));
  writeFileSync(join(dir, `${slot}.h`), "");
  return record;
}

async function deadPid(): Promise<number> {
  const child = Bun.spawn(["/bin/sh", "-c", "exit 0"]);
  await child.exited;
  return child.pid;
}

const linux = (proc: string) => (pid: number) => readProcessStart(pid, { platform: "linux", procRoot: proc });

test("a live pid with no /proc entry stays reserved and keeps its record and sockets", async () => {
  const proc = fakeProc(process.pid);
  expect(await linux(proc)(process.pid)).toBe("unknown");
  const rec = writeRecord("aaaa0001", process.pid);
  const owners = new OwnerRegistry(dir, () => {}, { command: [], env: {} }, 1, linux(proc));
  await owners.scan();
  expect([owners.occupied, owners.gone(rec.leaseId), owners.leaseUnavailable(rec.leaseId)]).toEqual([
    1,
    undefined,
    true,
  ]);
  expect(existsSync(join(dir, "aaaa0001.json"))).toBe(true);
  expect(existsSync(join(dir, "aaaa0001.h"))).toBe(true);
});

test("affirmative evidence of exit releases the owner: ESRCH, zombie, or a younger process", async () => {
  const dead = await deadPid();
  expect(await linux(fakeProc(dead))(dead)).toBe("gone");
  const cases: Array<[string, number, (pid: number) => Promise<ProcessStart>]> = [
    ["bbbb0001", dead, linux(fakeProc(dead))],
    ["bbbb0002", process.pid, linux(fakeProc(process.pid, "Z"))],
    ["bbbb0003", process.pid, linux(fakeProc(process.pid, "S", TICKS + 6_000))],
  ];
  for (const [slot, pid, probe] of cases) {
    const rec = writeRecord(slot, pid);
    expect(await sameProcess(dir, rec as never, probe)).toBe(false);
    const owners = new OwnerRegistry(dir, () => {}, { command: [], env: {} }, 1, probe);
    await owners.scan();
    expect([slot, owners.occupied, owners.gone(rec.leaseId)]).toEqual([slot, 0, "lost"]);
    expect(existsSync(join(dir, `${slot}.json`))).toBe(false);
    expect(existsSync(join(dir, `${slot}.h`))).toBe(false);
  }
});

for (const order of ["disconnect probe first", "scan probe first"] as const)
  test(`a late identity probe cannot restore a finalized owner (${order})`, async () => {
    const record = writeRecord("cccc0001", process.pid, Date.now());
    const probes: Array<PromiseWithResolvers<ProcessStart>> = [];
    const probe = () => {
      const deferred = Promise.withResolvers<ProcessStart>();
      probes.push(deferred);
      return deferred.promise;
    };
    const owners = new OwnerRegistry(dir, () => {}, { command: [], env: {} }, 1, probe);
    const events: string[] = [];
    owners.webhooks = {
      emit: (_p: string, event: string) => void events.push(event),
    } as unknown as DaemonWebhooks;
    let peer: Bell | undefined;
    const control = await serveControl(join(dir, record.slot), {
      onRaw: (ch) => ch.close(),
      onBell(bell, msg) {
        peer = bell;
        if (msg.t === "hello") bell.send({ t: "hello", ...record });
      },
    });
    expect(await owners.scan()).toBe(1);
    // The control connection drops without a bye: the disconnect path starts probe 1.
    control.stop();
    peer?.close();
    await waitFor(() => probes.length === 1);
    await Bun.sleep(260);
    const scan = owners.scan();
    await waitFor(() => probes.length === 2);
    const [disconnect, scanned] = probes as [
      PromiseWithResolvers<ProcessStart>,
      PromiseWithResolvers<ProcessStart>,
    ];
    const alive: ProcessStart = { zombie: false, startedMs: record.startedAtMs };
    const [first, second] =
      order === "disconnect probe first" ? [disconnect, scanned] : [scanned, disconnect];
    first.resolve("gone");
    await Bun.sleep(10);
    second.resolve(alive);
    await scan;
    await Bun.sleep(10);
    expect([
      owners.occupied,
      owners.leaseUnavailable(record.leaseId),
      owners.keyUnavailable(record.createKey),
    ]).toEqual([0, false, false]);
    expect(owners.gone(record.leaseId)).toBe("lost");
    expect(owners.keyEnded(record.createKey)).toBe(true);
    expect(events).toEqual(["lease.lost"]);
    expect(existsSync(join(dir, `${record.slot}.tomb`))).toBe(true);
  });

async function waitFor(predicate: () => boolean, ms = 3000) {
  const deadline = Date.now() + ms;
  while (!predicate() && Date.now() < deadline) await Bun.sleep(5);
  expect(predicate()).toBe(true);
}
