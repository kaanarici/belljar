// SPDX-License-Identifier: Apache-2.0
import type { ScenarioResult, SuiteReport } from "./adapter.ts";

function fmtMs(v: number | undefined): string {
  if (v === undefined || !Number.isFinite(v)) return "-";
  return `${v.toFixed(1)}ms`;
}

function fmtLat(r: ScenarioResult): string {
  const l = r.metrics.latency;
  if (!l || l.n === 0) return "-";
  const p99 = l.p99Reliable ? `${l.p99Ms.toFixed(1)}` : `${l.p99Ms.toFixed(1)}*`;
  const p999 = l.p999Reliable ? `${l.p999Ms.toFixed(1)}` : `${l.p999Ms.toFixed(1)}*`;
  return `${l.p50Ms.toFixed(1)} / ${p99} / ${p999}`;
}

function fmtThroughput(r: ScenarioResult): string {
  const t = r.metrics.throughput;
  return t ? `${t.value} ${t.unit}` : "-";
}

function fmtRss(r: ScenarioResult): string {
  if (r.metrics.rssPerSessionMiB !== undefined) return `${r.metrics.rssPerSessionMiB} MiB/sess`;
  if (r.metrics.peakRssMiB !== undefined) return `${r.metrics.peakRssMiB} MiB peak`;
  return "-";
}

function fmtWire(r: ScenarioResult): string {
  const w = r.metrics.wireBytes;
  if (!w) return "-";
  const kb = (w.totalBytes / 1024).toFixed(1);
  return w.bytesPerOp !== undefined ? `${kb} KiB (${w.bytesPerOp} B/op)` : `${kb} KiB`;
}

function fmtRecovery(r: ScenarioResult): string {
  const parts: string[] = [];
  if (r.metrics.detectionMs !== undefined) parts.push(`det ${fmtMs(r.metrics.detectionMs)}`);
  if (r.metrics.recoveryMs !== undefined) parts.push(`rec ${fmtMs(r.metrics.recoveryMs)}`);
  return parts.length > 0 ? parts.join(", ") : "-";
}

function fmtEffects(r: ScenarioResult): string {
  const e = r.metrics.effects;
  if (!e) return "-";
  return `${e.observed}/${e.expected} (lost=${e.lost}, dup=${e.duplicated})`;
}

/** Render a concise Markdown comparison table with machine, method, and tail caveats (zero em dashes). */
export function renderMarkdownTable(report: SuiteReport): string {
  const workloads = report.scenarios.filter((s) => s.category === "workload");
  const failures = report.scenarios.filter((s) => s.category === "failure");
  const lines: string[] = [
    `# Architecture Comparison Baseline: ${report.adapter.name}`,
    "",
    `- Run ID: \`${report.runId}\` (${report.startedAt}, total ${(report.totalDurationMs / 1000).toFixed(1)}s, scale=\`${report.scale}\`)`,
    `- Adapter: \`${report.adapter.name}\` (${report.adapter.description})`,
    `- Commit: \`${report.machine.gitBranch}@${report.machine.gitCommit}\``,
    `- Machine: ${report.machine.cpuModel} (${report.machine.cpuCores} cores, ${report.machine.totalMemGiB} GiB RAM), ${report.machine.platform} ${report.machine.release} (${report.machine.arch})`,
    `- Runtime: Bun ${report.machine.bunVersion}, ${report.machine.chromeVersion}`,
    `- Host load avg (1/5/15m): start [${report.machine.loadAvgStart.join(", ")}]` +
      (report.machine.loadAvgEnd ? `, end [${report.machine.loadAvgEnd.join(", ")}]` : ""),
    `- Syscalls: ${report.machine.syscallsNote}`,
    `- RSS method: summed process-tree RSS via \`ps -axo pid=,ppid=,rss=\` across control plane, host(s), and browser descendants (note: on macOS, \`ps\` RSS includes shared framework mappings across Chrome subprocesses; PSS is Linux-only).`,
    `- Leaked PIDs after teardown: ${report.leakedPids.length === 0 ? "0" : report.leakedPids.join(", ")}`,
    "",
    "Tail note: values marked `*` have `n < 100` (for p99) or `n < 1000` (for p99.9) and equal or approximate observed max.",
    "",
    "## Workloads",
    "",
    "| Workload | Status | n | p50 / p99 / p99.9 (ms) | Throughput | RSS | Wire | Effects | Notes |",
    "|---|---|---:|---|---|---|---|---|---|",
  ];

  for (const w of workloads) {
    lines.push(
      `| \`${w.id}\` | ${w.status.toUpperCase()} | ${w.n} | ${fmtLat(w)} | ${fmtThroughput(w)} | ${fmtRss(w)} | ${fmtWire(w)} | ${fmtEffects(w)} | ${w.summary.replace(/\|/g, "/")} |`,
    );
  }

  lines.push(
    "",
    "## Failure Scenarios",
    "",
    "| Scenario | Status | n | Detect / Recovery | Effects | Notes |",
    "|---|---|---:|---|---|---|",
  );

  for (const f of failures) {
    lines.push(
      `| \`${f.id}\` | ${f.status.toUpperCase()} | ${f.n} | ${fmtRecovery(f)} | ${fmtEffects(f)} | ${f.summary.replace(/\|/g, "/")} |`,
    );
  }

  const notRunnable = report.scenarios.filter((s) => s.status === "not_runnable");
  if (notRunnable.length > 0) {
    lines.push("", "## Not Runnable Here", "");
    for (const s of notRunnable) {
      lines.push(`- \`${s.id}\`: ${s.reason ?? s.summary}`);
    }
  }

  lines.push("");
  return lines.join("\n");
}
