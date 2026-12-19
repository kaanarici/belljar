// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, statfsSync } from "node:fs";
import { loadavg, tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { names, type Scenario } from "./scenarios.ts";

function selection() {
  const { values } = parseArgs({
    options: { scenarios: { type: "string", default: "all" }, out: { type: "string" } },
  });
  const list = values.scenarios === "all" ? Object.keys(names) : values.scenarios.split(",");
  assert(
    list.every((key) => Object.hasOwn(names, key)) && new Set(list).size === list.length,
    `Choose all or unique names from ${Object.keys(names)}`,
  );
  return { list: list as Scenario[], out: values.out };
}

// Follow descendants even after reparenting. Chrome starts its own process group.
function monitor(root: number) {
  const tracked = new Set([root]);
  const observed = new Set([root]);
  const groups = new Set<number>();
  let peakKiB = 0;
  let chromeSeen = false;
  function sample() {
    const rows = execFileSync("ps", ["-axo", "pid=,ppid=,pgid=,rss=,comm="], {
      encoding: "utf8",
      maxBuffer: 8 * 1024 * 1024,
    })
      .trim()
      .split("\n")
      .map((line) => {
        const [pid, parent, group, rss, ...exe] = line.trim().split(/\s+/);
        return {
          pid: Number(pid),
          parent: Number(parent),
          group: Number(group),
          rss: Number(rss),
          chrome: /chrome|chromium/i.test(exe.join(" ")),
        };
      });
    assert(
      rows.some((r) => r.pid === process.pid),
      "process table unavailable",
    );
    let prior: number;
    do {
      prior = tracked.size;
      for (const row of rows) {
        if (tracked.has(row.parent) || groups.has(row.group)) tracked.add(row.pid);
        if (tracked.has(row.pid) && row.group === row.pid) groups.add(row.group);
      }
    } while (tracked.size !== prior);
    const live = rows.filter((row) => tracked.has(row.pid));
    tracked.clear();
    groups.clear();
    for (const row of live) {
      tracked.add(row.pid);
      observed.add(row.pid);
      if (row.group === row.pid || observed.has(row.group)) groups.add(row.group);
    }
    peakKiB = Math.max(
      peakKiB,
      live.reduce((sum, row) => sum + row.rss, 0),
    );
    const chrome = live.filter((row) => row.chrome);
    chromeSeen ||= chrome.length > 1;
    return { pids: live.map((r) => r.pid), chrome: chrome.length };
  }
  async function settle() {
    const end = performance.now() + 2000;
    let live = sample().pids;
    while (live.length && performance.now() < end) {
      await Bun.sleep(80);
      live = sample().pids;
    }
    return live;
  }
  async function finish() {
    const leaks = await settle();
    for (const pid of leaks) {
      try {
        process.kill(pid, "SIGKILL");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    }
    if (leaks.length) assert.deepEqual(await settle(), [], "unable to reap descendants");
    return {
      peakRssMiB: Math.round(peakKiB / 1024),
      leakedPids: leaks.length,
      leaks,
      chromeSeen,
      observedPids: observed.size,
    };
  }
  return { sample, finish };
}

function start(key: Scenario, home: string) {
  const cmd = [process.execPath, "--no-env-file", join(import.meta.dir, "scenarios.ts"), key];
  if (process.platform === "darwin") cmd.unshift("taskpolicy", "-c", "utility");
  return Bun.spawn(cmd, {
    env: {
      PATH: process.env.PATH,
      HOME: home,
      TMPDIR: home,
      CODEX_HOME: join(home, "codex"),
      CLAUDE_CONFIG_DIR: join(home, "claude"),
      NO_PROXY: "127.0.0.1,localhost",
      BELLJAR_CHROME_PATH: process.env.BELLJAR_CHROME_PATH,
    },
    stdout: "pipe",
    stderr: "inherit",
  });
}

async function measure(key: Scenario, home: string) {
  const uptime = execFileSync("uptime", { encoding: "utf8" }).trim();
  const load = loadavg();
  const begin = performance.now();
  const proc = start(key, home);
  const watch = monitor(proc.pid);
  const output = new Response(proc.stdout).text();
  let error: string | undefined;
  let metrics: Record<string, unknown> = {};
  const interrupt = () => {
    error = "interrupted";
    proc.kill("SIGTERM");
  };
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  let fetchSamples = 0;
  let fetchChrome = 0;
  try {
    while (proc.exitCode === null && !proc.signalCode) {
      const duringFetch = existsSync(join(home, "fetching"));
      const current = watch.sample();
      if (duringFetch) {
        fetchSamples++;
        fetchChrome = Math.max(fetchChrome, current.chrome);
      }
      if (performance.now() - begin > 90000 || error) {
        error ??= "scenario timeout";
        proc.kill("SIGKILL");
        break;
      }
      await Bun.sleep(60);
    }
    const code = await proc.exited;
    const line = (await output).trim().split("\n").at(-1);
    if (line) {
      const report = JSON.parse(line);
      metrics = report.metrics;
      error ??= report.error;
    }
    if (!line || code !== 0) error ??= `worker exited ${code}`;
  } catch (cause) {
    error = String(cause);
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
    if (proc.exitCode === null && !proc.signalCode) proc.kill("SIGKILL");
    await proc.exited;
  }
  const durationMs = Math.round(performance.now() - begin);
  const processes = await watch.finish();
  if (!processes.chromeSeen) error ??= "Chrome process not observed";
  if (key === "auth_fetch") {
    Object.assign(metrics, { fetchSamples, fetchChrome });
    if (!fetchSamples || fetchChrome) error ??= "browser-free fetch not verified";
  }
  return {
    scenario: names[key],
    pass: !error && processes.leakedPids === 0,
    durationMs,
    ...processes,
    load,
    performanceEligible: (load[0] ?? Infinity) < 8,
    uptime,
    metrics,
    error,
  };
}

const { list, out } = selection();
const results = [];
for (const key of list) {
  const disk = statfsSync(tmpdir());
  assert(disk.bavail * disk.bsize >= 20 * 1024 ** 3, "less than 20 GiB free");
  const home = mkdtempSync(join(tmpdir(), "adv-"));
  try {
    const result = await measure(key, home);
    results.push(result);
    console.error(result.scenario, result.pass ? "PASS" : "FAIL", result.error ?? "");
    if (result.error === "interrupted") break;
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}
const pass = results.length === list.length && results.every((r) => r.pass);
const json = JSON.stringify({ pass, requested: list, results }, null, 2);
if (out) await Bun.write(out, `${json}\n`);
else console.log(json);
if (!pass) process.exitCode = 1;
