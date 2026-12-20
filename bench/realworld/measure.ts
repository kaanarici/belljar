// SPDX-License-Identifier: Apache-2.0
import { mkdtempSync, rmSync } from "node:fs";
import { browseTask, type Call, type Evidence, fetchTask } from "./probe.ts";
import { Failure, type Fault, type Mode, type Outcome, screen, type Task } from "./tasks.ts";

class Tree {
  readonly pids = new Set<number>();
  readonly chrome = new Set<number>();
  peak = 0;
  samples = 0;
  constructor(readonly home: string) {}
  sample() {
    const ps = Bun.spawnSync(["ps", "-axo", "pid=,ppid=,rss=,comm="]);
    if (!ps.success) throw new Error("ps failed");
    const rows = ps.stdout
      .toString()
      .trim()
      .split("\n")
      .map((line) => {
        const [pid, ppid, rss, ...name] = line.trim().split(/\s+/);
        return {
          pid: Number(pid),
          ppid: Number(ppid),
          rss: Number(rss),
          chrome: /chrome/i.test(name.join(" ")),
        };
      });
    let last = -1;
    while (last !== this.pids.size) {
      last = this.pids.size;
      for (const row of rows) if (this.pids.has(row.ppid)) this.pids.add(row.pid);
    }
    const live = rows.filter((r) => this.pids.has(r.pid));
    for (const row of live) if (row.chrome) this.chrome.add(row.pid);
    this.peak = Math.max(
      this.peak,
      live.reduce((s, r) => s + r.rss, 0),
    );
    this.samples++;
    return live.map((r) => r.pid);
  }
  detached() {
    const found = Bun.spawnSync(["pgrep", "-f", this.home]);
    if (found.exitCode !== 1 && !found.success) throw new Error("pgrep failed");
    for (const pid of found.stdout.toString().trim().split("\n")) if (pid) this.pids.add(+pid);
  }
  async remaining() {
    this.detached();
    for (let n = 0; n < 20; n++) {
      const live = this.sample();
      if (!live.length) return [];
      await Bun.sleep(100);
    }
    this.detached();
    return this.sample();
  }
}

const network =
  /source_blocked|Fetch timed out|ERR_(?:CONNECTION|NAME|TUNNEL|TIMED|CERT|SSL|NETWORK|HTTP|EMPTY)|DNS |ECONN|ETIMEDOUT|ENOTFOUND|upstream_error|socket hang up|Fetch aborted|TLS |certificate|failed to connect/i;

function environment(home: string) {
  return {
    PATH: process.env.PATH,
    BUN_OPTIONS: `--preload=${import.meta.dir}/meter.ts`,
    HOME: home,
    TMPDIR: `${home}/`,
    XDG_RUNTIME_DIR: home,
    CODEX_HOME: `${home}/codex`,
    CLAUDE_CONFIG_DIR: `${home}/claude`,
  };
}

export async function attempt(task: Task, mode: Mode, fault?: Fault) {
  const home = mkdtempSync("/tmp/exp-realworld-");
  const tree = new Tree(home);
  const e: Evidence = { steps: [] };
  const startedAt = Date.now();
  let endedAt = 0;
  let bytes: { sent: number; received: number; sockets: number } | null = null;
  let opened = false;
  let detail = "";
  let outcome: Outcome = "pass";
  const cleanup: string[] = [];
  const call: Call = async (...args) => {
    const fetch = args[0] === "fetch";
    const op = fetch ? "fetch" : args.slice(0, 2).join(" ");
    e.steps.push(op);
    const script = "packages/cli/src/cli.ts";
    const child = Bun.spawn([process.execPath, script, ...args, "--json"], {
      env: environment(home),
      stdout: "pipe",
      stderr: "ignore",
      timeout: 30000,
      killSignal: "SIGKILL",
    });
    tree.pids.add(child.pid);
    const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    if (!out.trim()) throw new Error(`${op} exited ${code} ${child.signalCode ?? ""} without JSON`);
    const result: Awaited<ReturnType<Call>> = JSON.parse(out);
    if (code !== 0 || !result.ok) {
      const message = `${op}: ${result.code ?? code} ${result.error ?? ""}`.slice(0, 210);
      screen(message);
      throw new Failure(network.test(message) ? "network_error" : "belljar_error", message);
    }
    if (op === "browse open") opened = true;
    return result;
  };
  const timer = setInterval(() => tree.sample(), 75);
  try {
    if (mode === "fetch") await fetchTask(call, task, e, fault);
    else await browseTask(call, task, e, home, fault);
  } catch (error) {
    outcome = error instanceof Failure ? error.outcome : "belljar_error";
    detail = error instanceof Error ? error.message : String(error);
  } finally {
    endedAt ||= Date.now();
    if (mode === "browse") {
      try {
        const { pid } = await call("daemon", "status");
        if (pid) {
          tree.pids.add(pid);
          tree.sample();
        }
      } catch (error) {
        cleanup.push(String(error));
      }
      if (opened) {
        try {
          await call("browse", "close");
        } catch (error) {
          cleanup.push(String(error));
        }
      }
      try {
        await call("daemon", "stop");
      } catch (error) {
        cleanup.push(String(error));
      }
    }
    clearInterval(timer);
  }
  const leakedPids = await tree.remaining();
  const meter = Bun.file(`${home}/traffic.json`);
  if (await meter.exists()) bytes = await meter.json();

  if (!leakedPids.length) rmSync(home, { recursive: true, force: true });
  else cleanup.push(`live processes in ${home}`);
  if (
    !tree.peak ||
    !bytes?.sockets ||
    !Number.isFinite(bytes.received + bytes.sent) ||
    (mode === "browse" && !tree.chrome.size) ||
    (mode === "fetch" && tree.chrome.size)
  )
    cleanup.push("incomplete measurement");
  return {
    id: task.id,
    kind: task.kind,
    url: task.url,
    mode,
    fault,
    startedAt,
    outcome,
    detail,
    latencyMs: endedAt - startedAt,
    bytes: bytes ? bytes.received + bytes.sent : null,
    traffic: bytes,
    peakMiB: tree.peak / 1024,
    samples: tree.samples,
    pids: [...tree.pids],
    chromePids: [...tree.chrome],
    leakedPids,
    cleanup,
    evidence: e,
  };
}
export type Row = Awaited<ReturnType<typeof attempt>>;
