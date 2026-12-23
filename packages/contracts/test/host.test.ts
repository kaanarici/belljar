// SPDX-License-Identifier: Apache-2.0
// What is read from the machine: from files a kernel would have written, and from the machine the test runs on.
import { afterAll, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { readLinuxMemory, readLinuxPressure, ThisHost, waitingShare } from "../src/host.ts";

const GIB = 2 ** 30;
const dir = mkdtempSync(join(tmpdir(), "belljar-host-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function kernel(name: string, files: Record<string, string>): string {
  const root = join(dir, name);
  const machine = {
    "proc/meminfo": "MemTotal:       16777216 kB\nMemFree:  1048576 kB\nMemAvailable:   12582912 kB\n",
    "proc/pressure/cpu": "some avg10=12.50 avg60=1.00 avg300=0.00 total=125000\nfull avg10=0.00 avg60=0.00\n",
  };
  for (const [path, text] of Object.entries({ ...machine, ...files })) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

test("a machine without limits says what it has", () => {
  const root = kernel("bare", { "proc/self/cgroup": "0::/user.slice\n" });
  expect(readLinuxMemory(root)).toEqual({ memoryMiB: 16_384, availableMiB: 12_288 });
  expect(readLinuxPressure(root)).toBe(125);
});

test("in a container it is what is left there, and files kept in memory are not in the way", () => {
  const root = kernel("container", {
    "proc/self/cgroup": "0::/\n",
    "sys/fs/cgroup/memory.max": `${2 * GIB}\n`,
    "sys/fs/cgroup/memory.current": `${1.5 * GIB}\n`,
    "sys/fs/cgroup/memory.stat": `anon ${GIB / 2}\ninactive_file ${GIB / 2}\nactive_file ${GIB / 4}\n`,
    "sys/fs/cgroup/cpu.pressure": "some avg10=50.00 avg60=0.00 avg300=0.00 total=500000\n",
  });
  expect(readLinuxMemory(root)).toEqual({ memoryMiB: 2_048, availableMiB: 1_280 });
  expect(readLinuxPressure(root)).toBe(500);
});

test("limits of a group further out count as well, and the soft ones", () => {
  const root = kernel("service", {
    "proc/self/cgroup": "0::/system.slice/belljar.service\n",
    "sys/fs/cgroup/system.slice/belljar.service/memory.max": "max\n",
    "sys/fs/cgroup/system.slice/belljar.service/memory.high": `${8 * GIB}\n`,
    "sys/fs/cgroup/system.slice/belljar.service/memory.current": `${GIB}\n`,
    "sys/fs/cgroup/system.slice/memory.max": `${4 * GIB}\n`,
    "sys/fs/cgroup/system.slice/memory.current": `${3 * GIB}\n`,
  });
  expect(readLinuxMemory(root)).toEqual({ memoryMiB: 4_096, availableMiB: 1_024 });
});

test("a machine that is half busy has time to spare when it has many processors", () => {
  // A Mac says only how busy it is. Above 0.2 nothing is started ahead of demand, above 0.5 no more sessions are let in.
  expect(waitingShare(0.5, 18)).toBeLessThan(0.05);
  expect(waitingShare(0.5, 1)).toBeCloseTo(0.5);
  expect(waitingShare(0.95, 18)).toBeGreaterThan(0.5);
  expect([waitingShare(0, 8), waitingShare(1, 8)]).toEqual([0, 1]);
});

test("this machine has memory and processors, and knows what a program and its children use", async () => {
  const host = new ThisHost();
  const { cores, memoryMiB, availableMiB, cpuPressure } = host.read();
  expect(cores).toBeGreaterThan(0);
  expect(availableMiB).toBeGreaterThan(0);
  expect(availableMiB).toBeLessThanOrEqual(memoryMiB);
  expect(cpuPressure).toBeGreaterThanOrEqual(0);
  expect(cpuPressure).toBeLessThanOrEqual(1);
  // A shell whose child holds 200 MB.
  const hold =
    "const kept = Buffer.alloc(200 * 2 ** 20, 1); console.log(kept.length); setInterval(() => kept.length, 1e6)";
  const shell = spawn("/bin/sh", ["-c", `"${process.execPath}" -e '${hold}'; true`], {
    stdio: ["ignore", "pipe", "ignore"],
    detached: true,
  });
  try {
    await new Promise((resolve) => shell.stdout.once("data", resolve));
    const pid = shell.pid as number;
    const usedMiB = host.memoryOf([pid]).get(pid) ?? 0;
    expect(usedMiB).toBeGreaterThan(150);
    expect(usedMiB).toBeLessThan(600);
  } finally {
    process.kill(-(shell.pid as number), "SIGKILL");
  }
});
