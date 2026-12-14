// SPDX-License-Identifier: Apache-2.0
import { afterAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { HostAdmissionController } from "@belljar/contracts";
import { FirecrackerUdsClient } from "../src/firecracker-client.ts";
import { acquireHostLock, HOST_LOCK_FILE, HostLockHeldError } from "../src/host-lock.ts";
import { type HostReclaimAdapter, reclaimHost } from "../src/host-reclaim.ts";
import type { SignedCohortManifest } from "../src/manifest.ts";
import type { MicroVmHost, MicroVmSlot } from "../src/microvm.ts";
import { MAX_NETNS_SLOTS, NetnsSlotAllocator } from "../src/netns-egress.ts";
import { createVmCgroupPlacer, reclaimVmCgroups, type VmCgroup, type VmCgroupFs } from "../src/vm-cgroup.ts";
import { killAndReapVmm } from "../src/vmm-spawner.ts";
import { WarmPool } from "../src/warm-pool.ts";

const dirs: string[] = [];
const tempDir = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

describe("single-daemon host lock", () => {
  test("holds a kernel flock, blocks in-process duplicates, and never unlinks on release", () => {
    const dir = tempDir("belljar-lock-");
    const path = join(dir, HOST_LOCK_FILE);

    // A stale PID file with no active kernel flock is acquired cleanly without unlinking.
    writeFileSync(path, "4242\n");
    const lock = acquireHostLock(dir);
    expect(readFileSync(path, "utf8")).toBe(`${process.pid}\n`);
    expect(lock.held()).toBe(true);
    // A second provider in this same process collides on the same slots too.
    expect(() => acquireHostLock(dir)).toThrow(HostLockHeldError);

    // Another operator replaced the file: held() turns false and release() leaves the new file alone.
    unlinkSync(path);
    writeFileSync(path, "777\n");
    expect(lock.held()).toBe(false);
    lock.release();
    expect(readFileSync(path, "utf8")).toBe("777\n");

    const again = acquireHostLock(dir);
    expect(again.held()).toBe(true);
    again.release();
    expect(again.held()).toBe(false);
    // Lock file stays in place (never unlinked) so concurrent flock() openers share one inode.
    expect(readFileSync(path, "utf8")).toBe(`${process.pid}\n`);
  });

  test("enforces cross-process kernel flock exclusion and releases atomically on SIGKILL", async () => {
    const dir = tempDir("belljar-lock-proc-");
    const hostLockModule = resolve(import.meta.dir, "../src/host-lock.ts");
    const child = spawn(
      process.execPath,
      [
        "-e",
        `import { acquireHostLock } from ${JSON.stringify(hostLockModule)};
         acquireHostLock(${JSON.stringify(dir)});
         process.stdout.write("LOCKED\\n");
         setInterval(() => {}, 60_000);`,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    try {
      await new Promise<void>((resolveReady, rejectReady) => {
        let out = "";
        child.stdout?.on("data", (chunk: Buffer) => {
          out += chunk.toString("utf8");
          if (out.includes("LOCKED")) resolveReady();
        });
        child.once("exit", (code) => rejectReady(new Error(`child exited early: ${code}`)));
      });

      let caught: unknown;
      try {
        acquireHostLock(dir);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(HostLockHeldError);
      expect((caught as HostLockHeldError).holderPid).toBe(child.pid ?? 0);

      // SIGKILL the holder: kernel releases the flock immediately without stale-file races.
      child.kill("SIGKILL");
      await new Promise<void>((resolveExit) => child.once("exit", () => resolveExit()));

      const taken = acquireHostLock(dir);
      expect(taken.held()).toBe(true);
      taken.release();
    } finally {
      child.kill("SIGKILL");
    }
  });
});

describe("ordered crash reclaim", () => {
  const runtimeDir = "/run/belljar";

  function fakeHost(opts: { stuckPid?: number; failNetnsDelete?: string } = {}) {
    const log: string[] = [];
    const alive = new Set([101, 102, 103, 200, 201, 300]);
    const adapter: HostReclaimAdapter = {
      async exec({ command, args }) {
        const line = `${command} ${args.join(" ")}`;
        log.push(line);
        if (line === "nft list tables") {
          return {
            stdout: "table inet belljar_host_1\ntable inet belljar_host_7\ntable inet filter\n",
            stderr: "",
          };
        }
        if (line === "ip -o link show") {
          return {
            stdout:
              "1: lo: <LOOPBACK,UP> mtu 65536\n9: pvh1@if8: <BROADCAST> mtu 1280\n11: pvh7@if10: <BROADCAST>\n12: eth0: <UP>\n",
            stderr: "",
          };
        }
        if (line === "ip netns list")
          return { stdout: "belljar-vm-1 (id: 0)\nbelljar-vm-7\nother-ns\n", stderr: "" };
        if (line === "ip netns pids belljar-vm-1") return { stdout: "300\n", stderr: "" };
        if (line === "ip netns pids belljar-vm-7") return { stdout: "", stderr: "" };
        if (line === "nft delete table inet belljar_host_1") {
          throw new Error(
            "nft delete table inet belljar_host_1 failed (exit=1): Error: Could not process rule: No such file or directory",
          );
        }
        if (opts.failNetnsDelete && line === `ip netns del ${opts.failNetnsDelete}`) {
          throw new Error("ip netns del failed (exit=1): Device or resource busy");
        }
        return { stdout: "", stderr: "" };
      },
      listProcesses: () => [
        {
          pid: 101,
          argv: ["firecracker", "--api-sock", `${runtimeDir}/vm-dead/api.sock`, "--id", "vm-dead"],
        },
        {
          pid: 102,
          argv: ["firecracker", "--api-sock", `${runtimeDir}/vm-live/api.sock`, "--id", "vm-live"],
        },
        { pid: 103, argv: ["firecracker", "--api-sock", "/other/vm-x/api.sock", "--id", "vm-x"] },
        { pid: 200, argv: ["/usr/bin/firecracker", "--api-sock", `${runtimeDir}/vm-gone/api.sock`] },
        { pid: 201, argv: ["chrome", "--no-sandbox"] },
      ],
      kill: (pid, signal) => {
        log.push(`kill ${signal} ${pid}`);
        if (pid !== opts.stuckPid) alive.delete(pid);
      },
      isAlive: (pid) => alive.has(pid),
      sleep: async () => {},
    };
    return { adapter, log };
  }

  test("kills leaked VMMs before deleting nft tables, then veths, then netns, keeping owned slots", async () => {
    const { adapter, log } = fakeHost();
    const report = await reclaimHost({
      runtimeDir,
      ownsWorkDir: (dir) => dir === `${runtimeDir}/vm-live`,
      ownsSlot: (slot) => slot === 7,
      network: true,
      adapter,
    });
    expect(report).toEqual({
      killedPids: [101, 200],
      survivingWorkDirs: [],
      nftTables: ["belljar_host_1"],
      veths: ["pvh1"],
      netns: ["belljar-vm-1"],
      cgroups: [],
      failures: [],
    });
    expect(log).toEqual([
      "kill SIGKILL 101",
      "kill SIGKILL 200",
      "nft list tables",
      "nft delete table inet belljar_host_1",
      "ip -o link show",
      "ip link del pvh1",
      "ip netns list",
      "ip netns pids belljar-vm-1",
      "kill SIGKILL 300",
      "ip netns del belljar-vm-1",
    ]);
  });

  test("without the host lock only VMMs are reclaimed; survivors and busy netns are reported, not hidden", async () => {
    const lockless = fakeHost();
    const processOnly = await reclaimHost({
      runtimeDir,
      ownsWorkDir: () => false,
      ownsSlot: () => false,
      network: false,
      adapter: lockless.adapter,
    });
    expect(processOnly.killedPids).toEqual([101, 102, 200]);
    expect(lockless.log.some((line) => line.startsWith("ip ") || line.startsWith("nft "))).toBe(false);

    const stuck = fakeHost({ stuckPid: 200, failNetnsDelete: "belljar-vm-7" });
    const report = await reclaimHost({
      runtimeDir,
      ownsWorkDir: () => false,
      ownsSlot: () => false,
      network: true,
      adapter: stuck.adapter,
    });
    expect(report.killedPids).toEqual([101, 102]);
    expect(report.survivingWorkDirs).toEqual([`${runtimeDir}/vm-gone`]);
    expect(report.netns).toEqual(["belljar-vm-1"]);
    expect(report.failures.map((f) => f.step)).toEqual(["vmm_kill", "netns_delete"]);
  });

  test("reclaims abandoned empty vm-* cgroups while preserving owned, non-empty, and surviving-VMM cgroups", async () => {
    const removed: string[] = [];
    const cgroupFs: VmCgroupFs = {
      mkdir: () => {},
      write: () => {},
      readdir: () => ["vm-dead", "vm-live", "vm-gone", "vm-busy", "other"],
      readFile: (path) => (path.endsWith("/vm-busy/cgroup.procs") ? "9999\n" : ""),
      rmdir: (path) => {
        removed.push(path);
      },
    };
    const stuck = fakeHost({ stuckPid: 200 });
    const report = await reclaimHost({
      runtimeDir,
      ownsWorkDir: (dir) => dir === `${runtimeDir}/vm-live`,
      ownsSlot: () => false,
      network: false,
      vmCgroup: { root: "/cg/belljar", fs: cgroupFs, platform: "linux" },
      adapter: stuck.adapter,
    });
    expect(report.survivingWorkDirs).toEqual([`${runtimeDir}/vm-gone`]);
    expect(report.cgroups).toEqual(["/cg/belljar/vm-dead"]);
    expect(removed).toEqual(["/cg/belljar/vm-dead"]);
    expect(
      reclaimVmCgroups({ root: "/cg/belljar", fs: cgroupFs, platform: "darwin" }, { ownsVmId: () => false }),
    ).toEqual([]);
  });
});

describe("per-VM cgroup v2 confinement", () => {
  function memFs(failRoot = false) {
    const writes: Array<[string, string]> = [];
    const removed: string[] = [];
    const fs: VmCgroupFs = {
      mkdir: (path) => {
        if (failRoot) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
        writes.push([path, "<mkdir>"]);
      },
      write: (path, data) => {
        writes.push([path, data]);
      },
      rmdir: (path) => {
        removed.push(path);
      },
    };
    return { fs, writes, removed };
  }

  test("places the VMM, defers a 20 ms cpu.max to activate(), and runs warm-pool boots at cpu.weight=1", () => {
    const { fs, writes, removed } = memFs();
    const place = createVmCgroupPlacer({ root: "/cg/belljar", fs, platform: "linux" });
    const cg = place("vm-a", 4321);
    expect(cg?.path).toBe("/cg/belljar/vm-a");
    expect(writes).toEqual([
      ["/cg/belljar", "<mkdir>"],
      ["/cg/belljar/cgroup.subtree_control", "+cpu"],
      ["/cg/belljar/cgroup.subtree_control", "+memory"],
      ["/cg/belljar/vm-a", "<mkdir>"],
      ["/cg/belljar/vm-a/cgroup.procs", "4321"],
    ]);
    writes.length = 0;
    cg?.warmup();
    cg?.activate(2);
    expect(cg?.kill()).toBe(true);
    cg?.remove();
    expect(writes).toEqual([
      ["/cg/belljar/vm-a/cpu.weight", "1"],
      ["/cg/belljar/vm-a/cpu.weight", "100"],
      ["/cg/belljar/vm-a/cpu.max", "40000 20000"],
      ["/cg/belljar/vm-a/cgroup.kill", "1"],
    ]);
    expect(removed).toEqual(["/cg/belljar/vm-a"]);

    const capped = createVmCgroupPlacer({ root: "/cg/b", fs, platform: "linux", activeCpuCores: 0.5 });
    writes.length = 0;
    capped("vm-b", 1)?.activate(2);
    expect(writes.at(-1)).toEqual(["/cg/b/vm-b/cpu.max", "10000 20000"]);
  });

  test("is a silent no-op off Linux or when unprivileged", () => {
    const mac = memFs();
    expect(createVmCgroupPlacer({ fs: mac.fs, platform: "darwin" })("vm-a", 1)).toBeUndefined();
    expect(mac.writes).toEqual([]);

    const denied = memFs(true);
    const place = createVmCgroupPlacer({ fs: denied.fs, platform: "linux" });
    expect(place("vm-a", 1)).toBeUndefined();
    expect(place("vm-b", 2)).toBeUndefined();
  });

  test("killAndReapVmm falls back to cgroup.kill when signals do not confirm exit", async () => {
    const signals: string[] = [];
    let alive = true;
    const cgroupCalls: string[] = [];
    const cgroup: VmCgroup = {
      path: "/cg/vm",
      warmup: () => {},
      activate: () => {},
      kill: () => {
        cgroupCalls.push("kill");
        alive = false;
        return true;
      },
      remove: () => cgroupCalls.push("remove"),
    };
    const proc = {
      signal: (s: NodeJS.Signals) => signals.push(s),
      exitWithin: async () => {},
      exited: () => !alive,
    };
    expect(await killAndReapVmm(proc, cgroup)).toEqual({ exited: true });
    expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(cgroupCalls).toEqual(["kill", "remove"]);

    alive = true;
    expect(await killAndReapVmm(proc)).toEqual({ exited: false });
  });
});

describe("quiet warm-pool refills", () => {
  function pool(refillQuietMs: number) {
    const boots: Array<{ at: number; warmPool?: boolean }> = [];
    const start = performance.now();
    const vms = {
      unreapedCleanups: new Set(),
      async boot(_strategy: string, _deadline: number, opts: { warmPool?: boolean }) {
        boots.push({ at: performance.now() - start, warmPool: opts.warmPool });
        return { id: `vm-${boots.length}`, bootStrategy: "warm_vm_pool" } as unknown as MicroVmSlot;
      },
      destroySlot: async () => undefined,
    } as unknown as MicroVmHost;
    let n = 0;
    const admission = {
      tryAdmitWarmRefill: () => ({ admitted: true, slotId: `w${++n}` }),
      markWarmReady: () => {},
      releaseSlot: () => {},
    } as unknown as HostAdmissionController;
    const warm = new WarmPool({
      vms,
      admission,
      manifest: {} as SignedCohortManifest,
      bootStrategy: "warm_vm_pool",
      size: 1,
      autoRefill: true,
      prewarmPageCache: false,
      refillQuietMs,
      verifyCohort: () => {},
      isClosing: () => false,
    });
    return { warm, boots };
  }

  test("background refill waits out the quiet delay, explicit warmup does not", async () => {
    const { warm, boots } = pool(120);
    warm.scheduleRefill();
    await new Promise((r) => setTimeout(r, 40));
    expect(boots).toEqual([]);
    await Promise.all(warm.pending());
    expect(boots).toHaveLength(1);
    expect(boots[0]?.at).toBeGreaterThanOrEqual(100);
    expect(boots[0]?.warmPool).toBe(true);

    const fast = pool(5_000);
    await fast.warm.warmup(1);
    expect(fast.boots).toHaveLength(1);
  });

  test("stop() cuts the quiet delay short without booting", async () => {
    const { warm, boots } = pool(60_000);
    warm.scheduleRefill();
    const t0 = performance.now();
    warm.stop();
    await Promise.all(warm.pending());
    expect(performance.now() - t0).toBeLessThan(1_000);
    expect(boots).toEqual([]);
  });
});

describe("tactical fixes", () => {
  test("FirecrackerUdsClient opens one connection per request with Connection: close", async () => {
    const socketPath = join(tempDir("belljar-fc-uds-"), "api.sock");
    const headers: Array<string | undefined> = [];
    const sockets = new Set<Socket>();
    const server = http.createServer((req, res) => {
      headers.push(req.headers.connection);
      sockets.add(req.socket);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ firecracker_version: "1.18.0" }));
    });
    await new Promise<void>((r) => server.listen(socketPath, r));
    try {
      const client = new FirecrackerUdsClient(socketPath);
      await client.getVersion();
      await client.getVersion();
      expect(headers).toEqual(["close", "close"]);
      expect(sockets.size).toBe(2);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  test("NetnsSlotAllocator hands out slots round-robin instead of reusing the lowest free one", () => {
    const allocator = new NetnsSlotAllocator();
    expect(allocator.allocate().slot).toBe(0);
    expect(allocator.allocate().slot).toBe(1);
    allocator.release(0);
    expect(allocator.allocate().slot).toBe(2);
    expect(allocator.isInUse(0)).toBe(false);
    expect(allocator.isInUse(2)).toBe(true);

    const full = new NetnsSlotAllocator();
    for (let i = 0; i < MAX_NETNS_SLOTS; i++) full.allocate();
    full.release(5);
    expect(full.allocate().slot).toBe(5);
    expect(() => full.allocate()).toThrow(/Exhausted/);
  });
});
