// SPDX-License-Identifier: Apache-2.0
// Measures an installed router and daemon from the outside: jobs that really submit, at rising concurrency,
// then with the router and the browser host killed mid-work. The receiving site keeps the count, so a job
// only passes when its submission arrived exactly once. Run on a host set up by deploy/install.sh:
//   BELLJAR_API_KEY=... bun check.ts --site-ip 1.2.3.4 [--out report.json]
// Routed sessions never reach the host itself, so the site needs a public-looking address bound on it.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { createBrowser } from "@belljar/sdk";

const { values } = parseArgs({
  options: { out: { type: "string" }, endpoint: { type: "string" }, "site-ip": { type: "string" } },
});
const endpoint = values.endpoint ?? "http://127.0.0.1:8780";
const apiKey = process.env.BELLJAR_API_KEY ?? "";
const JOB_TIMEOUT_MS = 90_000;

const received = new Map<string, number>();
const site = Bun.serve({
  hostname: values["site-ip"] ?? "127.0.0.1",
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    const job = url.searchParams.get("job") ?? "";
    if (req.method === "POST") {
      await Bun.sleep(100);
      received.set(job, (received.get(job) ?? 0) + 1);
      return new Response("saved");
    }
    // The real button moves and has a look-alike, so a fixed position or a loose match submits nothing.
    const real = '<button id="go">Send application</button>';
    const decoy = '<button id="no">Save application draft</button>';
    const buttons = Bun.hash(job) % 2n === 0n ? real + decoy : decoy + real;
    return new Response(
      `<!doctype html><title>Apply</title><label>Full name <input id="name"></label>${buttons}<p id="state">open</p><script>
document.getElementById("go").onclick = async () => {
  const name = document.getElementById("name").value;
  if (name !== ${JSON.stringify(job)}) return;
  await fetch(location.href, { method: "POST" });
  document.getElementById("state").textContent = "Application received";
};</script>`,
      { headers: { "content-type": "text/html" } },
    );
  },
});
const origin = site.url.origin;

interface JobResult {
  readonly job: string;
  readonly ok: boolean;
  readonly openMs?: number;
  readonly totalMs: number;
  /** How long each step took, to name what a slow job waited for. */
  readonly steps: Readonly<Record<string, number>>;
  readonly error?: string;
}

let sequence = 0;
async function runJob(phase: string, waitMs = 0, onOpen?: () => Promise<void>): Promise<JobResult> {
  const job = `${phase}-${++sequence}`;
  const started = performance.now();
  const since = () => Math.round(performance.now() - started);
  let openMs: number | undefined;
  const steps: Record<string, number> = {};
  let stepStarted = started;
  const mark = (step: string) => {
    const now = performance.now();
    steps[step] = Math.round(now - stepStarted);
    stepStarted = now;
  };
  const browser = createBrowser({ endpoint, apiKey });
  const work = async () => {
    const session = await browser.open({
      allow: [origin],
      ttlMs: JOB_TIMEOUT_MS,
      waitMs,
    });
    openMs = since();
    mark("open");
    try {
      await session.goto(`${origin}/?job=${job}`);
      mark("goto");
      await onOpen?.();
      const page = await session.snapshot();
      mark("snapshot");
      const name = page.find({ role: "textbox", name: "Full name" });
      const send = page.find({ role: "button", name: "Send application" });
      if (!name || !send) throw new Error("form not found");
      await session.act({ op: "fill", target: name, value: job }, { throwOnRefusal: true });
      mark("fill");
      await session.act({ op: "click", target: send }, { throwOnRefusal: true });
      mark("click");
      const deadline = Date.now() + 10_000;
      while (!(await session.snapshot({ diff: false })).tree.includes("Application received")) {
        if (Date.now() > deadline) throw new Error("no confirmation on the page");
        await Bun.sleep(50);
      }
      mark("confirm");
    } finally {
      await session.close("completed");
      mark("close");
    }
  };
  const timeout = Promise.withResolvers<never>();
  const timer = setTimeout(() => timeout.reject(new Error("job timed out")), JOB_TIMEOUT_MS);
  try {
    await Promise.race([work(), timeout.promise]);
    return { job, ok: received.get(job) === 1, openMs, totalMs: since(), steps };
  } catch (error) {
    const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    return { job, ok: false, openMs, totalMs: since(), steps, error: text.slice(0, 200) };
  } finally {
    clearTimeout(timer);
    await browser.close().catch(() => {});
  }
}

const quantile = (sorted: number[], q: number) =>
  sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))];
const systemctl = (...args: string[]) =>
  execFileSync("sudo", ["systemctl", ...args], { encoding: "utf8" }).trim();
/** The daemon's cgroup, which includes every Chrome it started. */
const daemonMiB = () =>
  Math.round(
    Number(readFileSync("/sys/fs/cgroup/system.slice/belljar-daemon.service/memory.current", "utf8")) /
      2 ** 20,
  );

/** Longest pauses while jobs ran: in each service, in this process, and CPU time the host took away. */
function watchStalls() {
  const cpu = () =>
    readFileSync("/proc/stat", "utf8").split("\n", 1)[0]?.trim().split(/\s+/).slice(1).map(Number) ?? [];
  const before = cpu();
  const worst = { daemonMs: 0, routerMs: 0, selfMs: 0 };
  let running = true;
  const probe = async (name: "daemonMs" | "routerMs", port: number) => {
    while (running) {
      const started = performance.now();
      await fetch(`http://127.0.0.1:${port}/livez`).catch(() => {});
      worst[name] = Math.max(worst[name], Math.round(performance.now() - started));
      await Bun.sleep(50);
    }
  };
  const self = async () => {
    while (running) {
      const started = performance.now();
      await Bun.sleep(20);
      worst.selfMs = Math.max(worst.selfMs, Math.round(performance.now() - started - 20));
    }
  };
  const done = Promise.all([probe("daemonMs", 8790), probe("routerMs", 8780), self()]);
  return async () => {
    running = false;
    await done;
    const spent = cpu().map((v, i) => v - (before[i] ?? 0));
    const total = spent.slice(0, 8).reduce((a, b) => a + b, 0) || 1;
    const percent = (i: number) => Math.round(((spent[i] ?? 0) / total) * 100);
    return { ...worst, cpuIdlePct: percent(3), cpuDiskWaitPct: percent(4), cpuStolenPct: percent(7) };
  };
}
const chromeCount = () => {
  try {
    return Number(execFileSync("pgrep", ["-u", "belljar", "-fc", "user-data-dir"], { encoding: "utf8" }));
  } catch {
    return 0;
  }
};
async function ready(what: string, port: number): Promise<number> {
  const started = performance.now();
  while (
    !(await fetch(`http://127.0.0.1:${port}/readyz`).then(
      (r) => r.ok,
      () => false,
    ))
  ) {
    if (performance.now() - started > 30_000) throw new Error(`${what} did not become ready`);
    await Bun.sleep(50);
  }
  return Math.round(performance.now() - started);
}

interface PhaseReport {
  readonly phase: string;
  readonly jobs: number;
  readonly completed: number;
  readonly duplicates: number;
  readonly submittedButFailed: number;
  readonly chromeLeft: number;
  readonly nextJobWorks?: boolean;
  readonly errors?: Readonly<Record<string, number>>;
}

function summarize<T extends { chromeLeft: number }>(phase: string, results: JobResult[], extra: T) {
  const jobs = results.map((r) => r.job);
  const opens = results.flatMap((r) => r.openMs ?? []).sort((a, b) => a - b);
  const totals = results
    .filter((r) => r.ok)
    .map((r) => r.totalMs)
    .sort((a, b) => a - b);
  const slowest = results.toSorted((a, b) => b.totalMs - a.totalMs)[0];
  const errors: Record<string, number> = {};
  for (const r of results) if (r.error) errors[r.error] = (errors[r.error] ?? 0) + 1;
  return {
    phase,
    jobs: results.length,
    completed: results.filter((r) => r.ok).length,
    duplicates: jobs.filter((j) => (received.get(j) ?? 0) > 1).length,
    submittedButFailed: results.filter((r) => !r.ok && received.has(r.job)).length,
    openP50Ms: quantile(opens, 0.5),
    openP95Ms: quantile(opens, 0.95),
    jobP50Ms: quantile(totals, 0.5),
    jobP95Ms: quantile(totals, 0.95),
    slowest: slowest?.steps,
    ...extra,
    ...(Object.keys(errors).length > 0 ? { errors } : {}),
  };
}

async function load(concurrency: number, total: number, waitMs = 0) {
  await runJob("warmup");
  const idleMiB = daemonMiB();
  let peakMiB = 0;
  const sampler = setInterval(() => {
    peakMiB = Math.max(peakMiB, daemonMiB());
  }, 250);
  const stalls = watchStalls();
  const results: JobResult[] = [];
  const started = performance.now();
  let left = total;
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (left-- > 0) results.push(await runJob(`load${concurrency}`, waitMs));
    }),
  );
  const seconds = (performance.now() - started) / 1_000;
  clearInterval(sampler);
  const longestPauses = await stalls();
  await Bun.sleep(2_000);
  return summarize(`${concurrency} at once${waitMs > 0 ? ", waiting" : ""}`, results, {
    jobsPerMinute: Math.round((results.filter((r) => r.ok).length / seconds) * 60),
    idleMiB,
    peakMiB,
    longestPauses,
    chromeLeft: chromeCount(),
  });
}

/** Kills `unit` once every job has a page open, then lets the jobs carry on. */
async function killMidWork(unit: "belljar-router" | "belljar-daemon", port: number) {
  const jobs = 4;
  let open = 0;
  const allOpen = Promise.withResolvers<void>();
  const killed = Promise.withResolvers<void>();
  const running = Array.from({ length: jobs }, () =>
    runJob(unit, 0, async () => {
      if (++open === jobs) allOpen.resolve();
      await killed.promise;
    }),
  );
  await Promise.race([allOpen.promise, Bun.sleep(30_000)]);
  systemctl("kill", "-s", "KILL", unit);
  const downMs = await ready(unit, port);
  killed.resolve();
  const results = await Promise.all(running);
  const after = await runJob(`${unit}-after`);
  await Bun.sleep(2_000);
  return summarize(`${unit} killed`, results, {
    backMs: downMs,
    nextJobWorks: after.ok,
    ...(after.error ? { nextJobError: after.error } : {}),
    chromeLeft: chromeCount(),
  });
}

const report: PhaseReport[] = [];
for (const [concurrency, total, waitMs] of [
  [1, 10, 0],
  [5, 25, 0],
  [20, 40, 0],
  [20, 40, 60_000],
] as const)
  report.push(await load(concurrency, total, waitMs));
report.push(await killMidWork("belljar-router", 8780));
report.push(await killMidWork("belljar-daemon", 8790));
site.stop(true);

for (const row of report) console.log(JSON.stringify(row));
if (values.out) writeFileSync(values.out, `${JSON.stringify(report, null, 2)}\n`);

// Speed is reported, not judged: shared machines vary. Lost, repeated or stranded work is a failure, and a
// phase that is meant to turn work away must still do some, and give the one honest reason for the rest.
const EXPECTED_REFUSAL: Readonly<Record<string, { readonly reason: RegExp; readonly atLeast: number }>> = {
  "20 at once": { reason: /capacity_refused/, atLeast: 1 },
  "belljar-daemon killed": { reason: /lease_lost/, atLeast: 0 },
};
const problems: string[] = [];
for (const row of report) {
  const expected = EXPECTED_REFUSAL[row.phase];
  const explained = Object.entries(row.errors ?? {})
    .filter(([message]) => expected?.reason.test(message))
    .reduce((sum, [, count]) => sum + count, 0);
  if (row.completed + explained !== row.jobs || row.completed < (expected?.atLeast ?? row.jobs))
    problems.push(`${row.phase}: ${row.completed} of ${row.jobs} done, ${explained} turned away as expected`);
  if (row.duplicates > 0) problems.push(`${row.phase}: ${row.duplicates} jobs submitted twice`);
  if (row.submittedButFailed > 0)
    problems.push(`${row.phase}: ${row.submittedButFailed} sent but reported failed`);
  if (row.chromeLeft > 0) problems.push(`${row.phase}: ${row.chromeLeft} Chrome processes left`);
  if (row.nextJobWorks === false) problems.push(`${row.phase}: the next job failed`);
}
for (const problem of problems) console.error(`FAIL ${problem}`);
process.exit(problems.length > 0 ? 1 : 0);
