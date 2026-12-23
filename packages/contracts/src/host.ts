// SPDX-License-Identifier: Apache-2.0
// What the machine says of itself: free memory, how busy its processors are, and what a program and its children use.
// In a container, or a service with limits, it is what is left of those.
import { readdirSync, readFileSync } from "node:fs";
import { availableParallelism, cpus, totalmem } from "node:os";
import { dirname, join } from "node:path";

const MIB = 2 ** 20;
const CGROUPS = "/sys/fs/cgroup";
/** How long one reading of the pressure covers. */
export const PRESSURE_MS = 2_000;

export interface HostReading {
  readonly cores: number;
  readonly memoryMiB: number;
  readonly availableMiB: number;
  /** The part of the time in which work waited for a processor, from 0 to 1. */
  readonly cpuPressure: number;
}

/** Where admission learns about the machine. Tests bring their own. */
export interface Host {
  read(): HostReading;
  /** The memory of each of these processes, with all they started. */
  memoryOf(pids: readonly number[]): Map<number, number>;
}

const text = (path: string): string => {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    // Without file handles left, every file would look as if it were not there.
    if (["EMFILE", "ENFILE"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    // Not every kernel, and not every group, has every file, and processes end.
    return "";
  }
};
const numberAfter = (label: RegExp, from: string): number | undefined => {
  const found = new RegExp(`${label.source}\\s*(\\d+(?:\\.\\d+)?)`, "m").exec(from)?.[1];
  return found === undefined ? undefined : Number(found);
};

/** The control group of this process, then those around it. */
function groups(root: string): string[] {
  const own = /^0::(\/.*)$/m.exec(text(join(root, "/proc/self/cgroup")))?.[1] ?? "/";
  const paths = [own];
  for (let path = own; path !== "/"; ) {
    path = dirname(path);
    paths.push(path);
  }
  return paths.map((path) => join(root, CGROUPS, path));
}

/** `root` stands in for `/` in tests. */
export function readLinuxMemory(root = "/"): Pick<HostReading, "memoryMiB" | "availableMiB"> {
  const meminfo = text(join(root, "/proc/meminfo"));
  const [total, available] = [numberAfter(/^MemTotal:/, meminfo), numberAfter(/^MemAvailable:/, meminfo)];
  if (total === undefined || available === undefined)
    throw new Error("/proc/meminfo says nothing of the memory");
  let memoryMiB = total / 1_024;
  let availableMiB = available / 1_024;
  for (const group of groups(root)) {
    const limits = ["memory.max", "memory.high"].map((name) => numberAfter(/^/, text(join(group, name))));
    const limit = Math.min(...limits.map((bytes) => bytes ?? Number.POSITIVE_INFINITY)) / MIB;
    if (limit === Number.POSITIVE_INFINITY) continue;
    const stat = text(join(group, "memory.stat"));
    // Files read before are kept in memory until somebody needs it, and count as used.
    const cached = (numberAfter(/^inactive_file/, stat) ?? 0) + (numberAfter(/^active_file/, stat) ?? 0);
    const used = ((numberAfter(/^/, text(join(group, "memory.current"))) ?? 0) - cached) / MIB;
    memoryMiB = Math.min(memoryMiB, limit);
    availableMiB = Math.min(availableMiB, Math.max(0, limit - used));
  }
  return { memoryMiB, availableMiB };
}

/** For how many milliseconds work has waited for a processor. Undefined where the kernel does not count it. */
export function readLinuxPressure(root = "/"): number | undefined {
  const files = [
    ...groups(root).map((group) => join(group, "cpu.pressure")),
    join(root, "/proc/pressure/cpu"),
  ];
  for (const file of files) {
    const micros = numberAfter(/^some .*total=/, text(file));
    if (micros !== undefined) return micros / 1_000;
  }
  return undefined;
}

function memoryOnLinux(pids: readonly number[]): Map<number, number> {
  const total = new Map(pids.map((pid) => [pid, 0]));
  if (!total.size) return total;
  const parents = new Map<number, number>();
  for (const name of readdirSync("/proc")) {
    const stat = /^\d+$/.test(name) ? text(`/proc/${name}/stat`) : "";
    // The name in front may have spaces and brackets.
    if (stat) parents.set(Number(name), Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]));
  }
  for (const pid of parents.keys()) {
    let at: number | undefined = pid;
    while (at && !total.has(at)) at = parents.get(at);
    if (!at) continue;
    const status = text(`/proc/${pid}/status`);
    const kib = numberAfter(/^RssAnon:/, status) ?? numberAfter(/^VmRSS:/, status) ?? 0;
    total.set(at, (total.get(at) ?? 0) + kib / 1_024);
  }
  return total;
}

interface Mac {
  freePercent(): number;
  children(pid: number): number[];
  footprintMiB(pid: number): number;
}

/** Asks the kernel of a Mac directly: starting `ps` or `sysctl` for it takes seconds when the machine is busy. */
function openMac(): Mac {
  type Call = (...args: unknown[]) => number;
  type Ffi = { dlopen(path: string, symbols: object): { symbols: Record<string, Call> } };
  const ffi = process.getBuiltinModule?.("bun:ffi") as Ffi | undefined;
  if (!ffi) throw new Error("Measuring this machine for admission needs Bun; set maxConcurrent instead");
  const { proc_listchildpids, proc_pid_rusage, sysctlbyname } = ffi.dlopen("/usr/lib/libSystem.B.dylib", {
    proc_listchildpids: { args: ["int", "ptr", "int"], returns: "int" },
    proc_pid_rusage: { args: ["int", "int", "ptr"], returns: "int" },
    sysctlbyname: { args: ["ptr", "ptr", "ptr", "ptr", "usize"], returns: "int" },
  }).symbols as Record<"proc_listchildpids" | "proc_pid_rusage" | "sysctlbyname", Call>;
  const pids = new Int32Array(1_024);
  // `struct rusage_info_v0`: its tenth number is the footprint in bytes, without what programs share.
  const usage = new BigUint64Array(12);
  const percent = new Int32Array(1);
  return {
    freePercent() {
      const size = new BigUint64Array([4n]);
      const name = Buffer.from("kern.memorystatus_level\0");
      if (sysctlbyname(name, percent, size, null, 0)) throw new Error("kern.memorystatus_level is not there");
      return percent[0] ?? 0;
    },
    children: (pid) => [...pids.subarray(0, Math.max(0, proc_listchildpids(pid, pids, pids.byteLength)))],
    footprintMiB: (pid) => (proc_pid_rusage(pid, 0, usage) ? 0 : Number(usage[9]) / MIB),
  };
}

function memoryOnMac(mac: Mac, pids: readonly number[]): Map<number, number> {
  const familyMiB = (pid: number): number =>
    mac.children(pid).reduce((sum, child) => sum + familyMiB(child), mac.footprintMiB(pid));
  return new Map(pids.map((pid) => [pid, familyMiB(pid)]));
}

/**
 * About how often work finds every processor taken, when they are busy for this part of the time: of 18 that are half
 * busy, one is nearly always free. (Sakasegawa's approximation for a queue with several servers.)
 */
export const waitingShare = (busy: number, cores: number): number => busy ** (Math.sqrt(2 * (cores + 1)) - 1);

export class ThisHost implements Host {
  readonly #mac = process.platform === "darwin" ? openMac() : undefined;
  #last = { waited: 0, all: 0, atMs: 0, pressure: 0 };

  /** Of the last two seconds. The averages of the kernel take longer to show that many have come at once. */
  #cpuPressure(): number {
    const now = performance.now();
    const last = this.#last;
    if (last.atMs && now - last.atMs < PRESSURE_MS) return last.pressure;
    const counted = process.platform === "linux" ? readLinuxPressure() : undefined;
    const { waited, all } = counted === undefined ? this.#busy() : { waited: counted, all: now };
    const share = last.atMs ? Math.min(1, (waited - last.waited) / Math.max(1, all - last.all)) : 0;
    const pressure = counted === undefined ? waitingShare(share, availableParallelism()) : share;
    this.#last = { waited, all, atMs: now, pressure };
    return pressure;
  }
  /** For where the kernel does not say how long work waits. */
  #busy(): { waited: number; all: number } {
    const times = cpus().map((cpu) => cpu.times);
    const idle = times.reduce((sum, time) => sum + time.idle, 0);
    const all = times.reduce((sum, time) => sum + time.idle + time.user + time.nice + time.sys + time.irq, 0);
    return { waited: all - idle, all };
  }

  read(): HostReading {
    const memoryMiB = totalmem() / MIB;
    const memory = this.#mac
      ? // What the kernel itself goes by before it ends programs. `freemem()` leaves out all it could take back.
        { memoryMiB, availableMiB: (memoryMiB * this.#mac.freePercent()) / 100 }
      : readLinuxMemory();
    return { cores: availableParallelism(), ...memory, cpuPressure: this.#cpuPressure() };
  }

  memoryOf(pids: readonly number[]): Map<number, number> {
    return this.#mac ? memoryOnMac(this.#mac, pids) : memoryOnLinux(pids);
  }
}
