#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { release as osRelease } from "node:os";
import { dirname, resolve } from "node:path";
import { inspectChromeBinary, isProcessAlive } from "@belljar/engine";
import type { runLiveWebDiagnostic } from "@belljar/evals";
import type { GoldenMode } from "@belljar/oracle";
import { createBrowser, EgressRefusedError } from "@belljar/sdk";
import {
  type CliCommandSpec,
  emitError,
  formatCommandUsage,
  getStringList,
  getTrimmedString,
  type ParsedCliArgs,
  parseCommandArgs,
  parsePositiveIntOption,
} from "./args.ts";
import { runBrowseCommand, runLocalDaemonCommand } from "./browse.ts";
import { runMcpCommand } from "./mcp.ts";
import { parseSessionStealthFlags, STEALTH_SESSION_CLI_OPTIONS } from "./stealth-flags.ts";
import { writeTimelineHtml } from "./view.ts";

/** The agent skill shipped at the repo root; `mkdir -p .agents/skills/belljar && belljar skill > .agents/skills/belljar/SKILL.md` installs it. */
export const SKILL_PATH = resolve(import.meta.dir, "../../../skills/belljar/SKILL.md");

function usage(): string {
  return [
    "belljar <command> [options]",
    "",
    "Commands:",
    "  doctor                  Check Chrome, cold launch, deny-all egress, and process reaping",
    "  open <url> --allow <o>  Open a URL in a single-use browser and print its snapshot",
    "  browse <subcommand>     Stateful session: open, goto, snapshot, click, fill, act, tabs, handoff, resume, close",
    "  mcp [--allow <o>]       Serve browser tools over MCP (stdio, or loopback HTTP with --http)",
    "  view <trace>            Render a .belljartrace or receipts JSON as a static HTML timeline",
    "  skill                   Print the Belljar agent skill (SKILL.md)",
    "  daemon status|stop      Inspect or stop the local daemon that browse auto-starts",
    "",
    "Self-hosting:",
    "  daemon [options]        Run the single-host lease daemon",
    "  router [options]        Run the multi-node FleetRouter",
    "",
    "Maintainer benchmarks:",
    "  oracle                  Golden Reference Oracle fidelity suite",
    "  eval                    Tier-1 determinism and torture suite",
    "  bench                   Latency and reliability benchmark",
    "  bench-live              Live public-web diagnostic panel",
    "",
    'Run "belljar <command> --help" for options.',
  ].join("\n");
}

export function readSkill(path = SKILL_PATH): { ok: true; text: string } | { ok: false; error: string } {
  if (!existsSync(path)) {
    return {
      ok: false,
      error: `Belljar skill not found at ${path}. Run this from a Belljar checkout that includes skills/belljar/SKILL.md.`,
    };
  }
  return { ok: true, text: readFileSync(path, "utf8") };
}

function extractUpstreamProxyError(tree: string): string | null {
  const match = tree.match(/upstream_error:\s*[^\n]+/i);
  return match ? match[0].trim() : null;
}

function writeJsonOut(outPath: string | undefined, payload: unknown): void {
  if (!outPath) return;
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`);
}

/** The oracle fidelity suite is verified against Google Chrome; Chromium builds drift in subtle ways. */
export function chromeFlavorWarning(executablePath: string): string | null {
  return /chromium/i.test(executablePath) && !/google[ -]?chrome/i.test(executablePath)
    ? `${executablePath} looks like Chromium, not Google Chrome. Belljar's oracle fidelity results are verified against Google Chrome Stable; install it or set BELLJAR_CHROME_PATH.`
    : null;
}

async function runDoctor(jsonOnly: boolean): Promise<number> {
  const checks: Array<{ name: string; ok: boolean; detail: string; hint?: string }> = [];
  const warnings: string[] = [];
  let chromeInfo: ReturnType<typeof inspectChromeBinary> | null = null;

  try {
    chromeInfo = inspectChromeBinary();
    const flavor = chromeFlavorWarning(chromeInfo.executablePath);
    if (flavor) warnings.push(flavor);
    const isFullSha256 = /^sha256:[0-9a-f]{64}$/.test(chromeInfo.digest);
    checks.push({
      name: "chrome_binary",
      ok: isFullSha256 && chromeInfo.major > 0,
      detail: `${chromeInfo.executablePath} (${chromeInfo.productName ?? "Chrome"} ${chromeInfo.version}, ${chromeInfo.digest})`,
      ...(!isFullSha256 ? { hint: "Binary digest did not match sha256:<64 hex>" } : {}),
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    checks.push({
      name: "chrome_binary",
      ok: false,
      detail: msg,
      hint: "Install Google Chrome Stable or set BELLJAR_CHROME_PATH=/path/to/google-chrome",
    });
  }

  let coldLaunchMs = 0;
  let leakedPids: number[] = [];

  if (chromeInfo) {
    const browser = createBrowser({ warmPoolSize: 0, maxConcurrent: 1 });
    const t0 = performance.now();
    try {
      const session = await browser.open({ ttlMs: 15_000 });
      coldLaunchMs = Math.max(1, Math.round(performance.now() - t0));
      checks.push({
        name: "cold_launch",
        ok: true,
        detail: `Ready in ${coldLaunchMs}ms (boot=${session.readiness.bootMode}, digest=${session.readiness.engineDigest})`,
      });

      let egressBlockedCorrectly = false;
      let egressDetail = "";
      try {
        await session.goto("https://example.com", { timeoutMs: 5_000 });
        egressDetail = "Deny-all egress unexpectedly allowed navigation to https://example.com";
      } catch (err) {
        if (err instanceof EgressRefusedError && err.reason === "origin_not_allowed") {
          egressBlockedCorrectly = true;
          egressDetail = `Refused unallowed origin as expected (${err.reason})`;
        } else {
          egressDetail = `Unexpected error: ${err instanceof Error ? err.message : String(err)}`;
        }
      }
      checks.push({
        name: "deny_all_egress",
        ok: egressBlockedCorrectly,
        detail: egressDetail,
        ...(!egressBlockedCorrectly
          ? { hint: "Verify HostEgressBroker refuses navigation when no allow list is passed" }
          : {}),
      });

      const retired = await session.close("completed");
      await browser.close();
      await new Promise((r) => setTimeout(r, 80));
      const candidatePids = [...(retired.reapedPid ? [retired.reapedPid] : []), ...browser.liveTrackedPids];
      leakedPids = [...new Set(candidatePids)].filter((pid) => isProcessAlive(pid));
      checks.push({
        name: "process_reap",
        ok: leakedPids.length === 0,
        detail:
          leakedPids.length === 0
            ? "0 leaked Chrome processes"
            : `Leaked Chrome PIDs: ${leakedPids.join(", ")}`,
        ...(leakedPids.length > 0 ? { hint: "Check OS signal / process group cleanup permissions" } : {}),
      });
    } catch (error) {
      await browser.close().catch(() => {});
      const msg = error instanceof Error ? error.message : String(error);
      checks.push({
        name: "cold_launch",
        ok: false,
        detail: msg,
        hint: "Ensure Google Chrome can launch with --headless=new and stdio pipe fd 3/4 on this host",
      });
    }
  }

  const allPassed = checks.every((c) => c.ok);
  const payload = {
    ok: allPassed,
    platform: process.platform,
    osRelease: osRelease(),
    arch: process.arch,
    chrome: chromeInfo
      ? {
          executablePath: chromeInfo.executablePath,
          ...(chromeInfo.productName ? { productName: chromeInfo.productName } : {}),
          version: chromeInfo.version,
          major: chromeInfo.major,
          digest: chromeInfo.digest,
        }
      : null,
    coldLaunchMs,
    leakedPids,
    checks,
    warnings,
  };

  if (jsonOnly) {
    console.log(JSON.stringify(payload, null, 2));
  } else {
    console.log(`Belljar Doctor (${payload.platform} ${payload.osRelease} ${payload.arch})`);
    if (chromeInfo) {
      console.log(`Chrome: ${chromeInfo.version} (${chromeInfo.executablePath})`);
      console.log(`Digest: ${chromeInfo.digest}`);
    }
    for (const check of checks) {
      const icon = check.ok ? "PASS" : "FAIL";
      console.log(`  [${icon}] ${check.name}: ${check.detail}`);
      if (!check.ok && check.hint) {
        console.log(`         fix: ${check.hint}`);
      }
    }
    for (const warning of warnings) console.log(`  [WARN] ${warning}`);
  }

  return allPassed ? 0 : 1;
}

async function runOpenCommand(parsed: ParsedCliArgs, usageText: string): Promise<number> {
  const jsonOnly = parsed.values.json === true;
  const allow = getStringList(parsed.values.allow);
  const timeoutCheck = parsePositiveIntOption(
    "--timeout-ms",
    typeof parsed.values["timeout-ms"] === "string" ? parsed.values["timeout-ms"] : undefined,
  );
  if (!timeoutCheck.ok) {
    return emitError(jsonOnly, "bad_request", timeoutCheck.error, 1);
  }
  const timeoutMs = timeoutCheck.value ?? 15_000;
  const stealthCheck = parseSessionStealthFlags(parsed.values);
  if (!stealthCheck.ok) {
    return emitError(jsonOnly, "bad_request", stealthCheck.error, 1);
  }

  if (parsed.positionals.length > 1) {
    return emitError(
      jsonOnly,
      "bad_request",
      `Unexpected extra argument(s): ${parsed.positionals.slice(1).join(" ")}\n\n${usageText}`,
      1,
    );
  }
  const targetUrl = parsed.positionals[0];
  if (!targetUrl) {
    return emitError(jsonOnly, "bad_request", `Missing <url>.\n\n${usageText}`, 1);
  }

  const browser = createBrowser({ warmPoolSize: 0, maxConcurrent: 1 });
  try {
    const session = await browser.open({
      ...(allow.length > 0 ? { allow } : {}),
      ...stealthCheck.value,
      ttlMs: Math.max(30_000, timeoutMs * 2),
    });
    try {
      const nav = await session.goto(targetUrl, { waitUntil: "load", timeoutMs });
      const snap = await session.snapshot({ diff: false });
      const upstreamErr =
        nav.status === 502 || nav.status === 504 ? extractUpstreamProxyError(snap.tree) : null;
      const isChromeErrorPage =
        nav.url.startsWith("chrome-error://") || snap.url.startsWith("chrome-error://");
      const navOk = nav.receipt.outcome === "ok" && upstreamErr === null && !isChromeErrorPage;
      const failureReason = !navOk
        ? (upstreamErr ??
          nav.receipt.detail ??
          (isChromeErrorPage
            ? `Navigation failed: browser error page (${nav.url})`
            : `Navigation failed (${nav.receipt.outcome}, status=${nav.status ?? "n/a"})`))
        : undefined;

      if (jsonOnly) {
        console.log(
          JSON.stringify(
            {
              ok: navOk,
              url: nav.url,
              status: nav.status,
              navMs: nav.navMs,
              ...(session.persona ? { persona: session.persona } : {}),
              ...(failureReason ? { error: failureReason } : {}),
              snapshot: snap,
            },
            null,
            2,
          ),
        );
      } else if (navOk) {
        console.log(snap.tree);
      } else {
        console.error(failureReason);
      }
      return navOk ? 0 : 1;
    } finally {
      await session.close("completed");
    }
  } catch (error) {
    if (error instanceof EgressRefusedError && error.reason === "origin_not_allowed" && allow.length === 0) {
      const origin = URL.parse(error.url)?.origin ?? error.url;
      const hint = `${origin} is not allowed (origin_not_allowed); pass --allow ${origin} or --allow "*" for public internet`;
      return emitError(jsonOnly, "open_failed", hint, 1);
    }
    const msg = error instanceof Error ? error.message : String(error);
    return emitError(jsonOnly, "open_failed", msg, 1);
  } finally {
    await browser.close();
  }
}

export interface RunCliDependencies {
  runLiveWebDiagnostic?: typeof runLiveWebDiagnostic;
}

interface RunnableCliCommand extends CliCommandSpec {
  readonly run: (parsed: ParsedCliArgs, usageText: string, deps: RunCliDependencies) => Promise<number>;
}

const LOCAL_COMMANDS: Readonly<Record<string, RunnableCliCommand>> = {
  doctor: {
    name: "doctor",
    usageLine: "doctor [options]",
    summary: "Verify Chrome binary, cold launch, deny-all egress, and zero leaked processes.",
    allowPositionals: false,
    options: {
      json: { type: "boolean", help: "Emit JSON diagnostics" },
    },
    run: (parsed) => runDoctor(parsed.values.json === true),
  },
  open: {
    name: "open",
    usageLine: "open <url> --allow <origin> [options]",
    summary: "Open a URL in a single-use browser and print its accessibility snapshot.",
    allowPositionals: true,
    options: {
      allow: {
        type: "string",
        multiple: true,
        valueName: "<origin>",
        help: "Allowed egress origin (repeatable; use '*' for public internet)",
      },
      "timeout-ms": {
        type: "string",
        valueName: "<ms>",
        help: "Navigation timeout in milliseconds (default: 15000)",
      },
      ...STEALTH_SESSION_CLI_OPTIONS,
      json: { type: "boolean", help: "Emit JSON output" },
    },
    run: (parsed, usageText) => runOpenCommand(parsed, usageText),
  },
  view: {
    name: "view",
    usageLine: "view <trace.belljartrace|receipts.json> [--out <path>]",
    summary:
      "Render a .belljartrace NDJSON file or a flight-trace / receipts JSON export as a self-contained HTML timeline.",
    allowPositionals: true,
    options: {
      out: { type: "string", valueName: "<path>", help: "Write HTML here (default: a temp .html file)" },
    },
    run: async (parsed, usageText) => {
      const [input, ...extra] = parsed.positionals;
      if (!input || extra.length > 0) {
        console.error(`Expected exactly one input file.\n\n${usageText}`);
        return 1;
      }
      try {
        console.log(writeTimelineHtml(input, getTrimmedString(parsed.values.out)));
        return 0;
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        return 1;
      }
    },
  },
  skill: {
    name: "skill",
    usageLine: "skill",
    summary:
      "Print the Belljar agent skill. Install it with: mkdir -p .agents/skills/belljar && belljar skill > .agents/skills/belljar/SKILL.md",
    allowPositionals: false,
    options: {},
    run: async () => {
      const skill = readSkill();
      if (!skill.ok) {
        console.error(skill.error);
        return 1;
      }
      process.stdout.write(skill.text);
      return 0;
    },
  },
  oracle: {
    name: "oracle",
    usageLine: "oracle [options]",
    summary: "Run the Golden Reference Oracle fidelity suite against stock Chrome.",
    allowPositionals: false,
    options: {
      strict: { type: "boolean", help: "Exit non-zero on fidelity diffs or leaked PIDs" },
      json: { type: "boolean", help: "Emit JSON report" },
      "no-bench": { type: "boolean", help: "Skip the warm-pool latency microbenchmark" },
      "golden-mode": {
        type: "string",
        valueName: "<headless-new|headed>",
        help: "Reference Chrome mode (default: headless-new)",
      },
      out: { type: "string", valueName: "<path>", help: "Write JSON report to file" },
    },
    run: async (parsed) => {
      const strict = parsed.values.strict === true;
      const jsonOnly = parsed.values.json === true;
      const includeBench = parsed.values["no-bench"] !== true;
      const outPath = getTrimmedString(parsed.values.out);
      const modeRaw =
        typeof parsed.values["golden-mode"] === "string" ? parsed.values["golden-mode"].trim() : undefined;
      if (modeRaw !== undefined && modeRaw !== "headless-new" && modeRaw !== "headed") {
        console.error(`Invalid --golden-mode: "${modeRaw}" (expected headless-new|headed)`);
        return 1;
      }
      const goldenMode: GoldenMode = modeRaw === "headed" ? "headed" : "headless-new";
      const [{ formatOracleMarkdown, hasStrictFailures, runOracleSuite }, { runPostRuntimeOracleCheck }] =
        await Promise.all([import("@belljar/oracle"), import("@belljar/evals")]);

      let report = await runOracleSuite({ goldenMode });
      // Retry golden reference only when Chrome's own speculative preconnect caused TLS 1.3 PSK resumption (0x0029) on the reference capture.
      for (let attempt = 0; attempt < 4; attempt++) {
        if (!report.captures[0]?.documentRequest?.tlsClientHello?.extensions.includes("0029")) break;
        report = await runOracleSuite({ goldenMode });
      }
      if (includeBench) {
        const { runWarmPoolBenchmark } = await import("@belljar/engine/internal");
        report.warmPoolBench = (await runWarmPoolBenchmark(5)) as unknown as Record<string, unknown>;
      }
      const postRuntime = await runPostRuntimeOracleCheck(report.captures[0]);
      report.comparisons.push(postRuntime.comparison);
      const fullPayload = { ...report, postRuntimeOracle: postRuntime.summary };
      writeJsonOut(outPath, fullPayload);

      if (jsonOnly) {
        console.log(JSON.stringify(fullPayload, null, 2));
      } else {
        console.log(formatOracleMarkdown(report));
        console.log(
          `Post-runtime Oracle (after snapshot() + run()): ${postRuntime.summary.matches}/${postRuntime.summary.totalChecked} matched, ${postRuntime.summary.diffs} diffs (high=${postRuntime.summary.bySeverity.high}, med=${postRuntime.summary.bySeverity.medium}, low=${postRuntime.summary.bySeverity.low})`,
        );
        if (outPath) console.log(`Saved oracle report: ${outPath}`);
      }

      if (
        strict &&
        (hasStrictFailures(report) ||
          !postRuntime.summary.strictPassed ||
          !postRuntime.summary.batchRunExecuted ||
          !postRuntime.summary.snapshotExecuted ||
          postRuntime.leakedPids.length > 0)
      ) {
        console.error("STRICT ORACLE FAILURE: fidelity diffs or leaked PIDs detected.");
        return 1;
      }
      return 0;
    },
  },
  eval: {
    name: "eval",
    usageLine: "eval [options]",
    summary: "Run the Tier-1 determinism and browser torture evaluation suite.",
    allowPositionals: false,
    options: {
      json: { type: "boolean", help: "Emit JSON report" },
      out: { type: "string", valueName: "<path>", help: "Write JSON report to file" },
    },
    run: async (parsed) => {
      const jsonOnly = parsed.values.json === true;
      const outPath = getTrimmedString(parsed.values.out);
      const { formatTortureMarkdown, runTier1TortureSuite } = await import("@belljar/evals");
      const report = await runTier1TortureSuite();
      writeJsonOut(outPath, report);

      if (jsonOnly) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(formatTortureMarkdown(report));
        if (outPath) console.log(`Saved eval report: ${outPath}`);
      }
      return report.allPassed ? 0 : 1;
    },
  },
  bench: {
    name: "bench",
    usageLine: "bench [options]",
    summary: "Run the full Belljar latency and reliability benchmark suite.",
    allowPositionals: false,
    options: {
      iterations: { type: "string", valueName: "<n>", help: "Benchmark iterations (default: 5)" },
      baseline: { type: "string", valueName: "<path>", help: "Compare against baseline benchmark JSON" },
      out: { type: "string", valueName: "<path>", help: "Write JSON report to file" },
      json: { type: "boolean", help: "Emit JSON report" },
    },
    run: async (parsed) => {
      const jsonOnly = parsed.values.json === true;
      const outPath = getTrimmedString(parsed.values.out);
      const baselinePath = getTrimmedString(parsed.values.baseline);
      const iterCheck = parsePositiveIntOption(
        "--iterations",
        typeof parsed.values.iterations === "string" ? parsed.values.iterations : undefined,
      );
      if (!iterCheck.ok) {
        console.error(iterCheck.error);
        return 1;
      }
      const iterations = iterCheck.value ?? 5;
      const { formatBenchMarkdown, runBenchmark } = await import("@belljar/evals");

      const report = await runBenchmark({
        iterations,
        ...(baselinePath ? { baselinePath } : {}),
        ...(outPath ? { outPath } : {}),
      });

      if (jsonOnly) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(formatBenchMarkdown(report));
        if (outPath) console.log(`Saved benchmark report: ${outPath}`);
      }

      if (
        !report.tier1Eval.allPassed ||
        !report.oraclePostRuntime.strictPassed ||
        !report.oraclePostRuntime.batchRunExecuted ||
        !report.oraclePostRuntime.snapshotExecuted ||
        report.leakedPids.length > 0
      ) {
        return 1;
      }
      return 0;
    },
  },
  "bench-live": {
    name: "bench-live",
    usageLine: "bench-live [options]",
    summary: "Run the live public-web diagnostic panel.",
    allowPositionals: false,
    options: {
      cohort: {
        type: "string",
        valueName: "<direct|isp|residential>",
        help: "Egress cohort (default: direct)",
      },
      sites: { type: "string", valueName: "<n>", help: "Limit number of sites tested" },
      flows: { type: "boolean", help: "Include multi-step flow diagnostics" },
      "no-strip-compare": { type: "boolean", help: "Skip paired asset-strip comparison" },
      "timeout-ms": { type: "string", valueName: "<ms>", help: "Per-site navigation timeout in ms" },
      out: { type: "string", valueName: "<path>", help: "Write JSON report to file" },
      json: { type: "boolean", help: "Emit JSON report" },
    },
    run: async (parsed, _usageText, deps) => {
      const jsonOnly = parsed.values.json === true;
      const outPath = getTrimmedString(parsed.values.out);
      const cohortRaw = typeof parsed.values.cohort === "string" ? parsed.values.cohort.trim() : undefined;
      if (
        cohortRaw !== undefined &&
        cohortRaw !== "direct" &&
        cohortRaw !== "isp" &&
        cohortRaw !== "residential"
      ) {
        console.error(`Invalid --cohort: "${cohortRaw}" (expected direct|isp|residential)`);
        return 1;
      }
      const cohort = cohortRaw === "isp" || cohortRaw === "residential" ? cohortRaw : "direct";
      const sitesCheck = parsePositiveIntOption(
        "--sites",
        typeof parsed.values.sites === "string" ? parsed.values.sites : undefined,
      );
      if (!sitesCheck.ok) {
        console.error(sitesCheck.error);
        return 1;
      }
      const timeoutCheck = parsePositiveIntOption(
        "--timeout-ms",
        typeof parsed.values["timeout-ms"] === "string" ? parsed.values["timeout-ms"] : undefined,
      );
      if (!timeoutCheck.ok) {
        console.error(timeoutCheck.error);
        return 1;
      }
      const compareAssetStrip = parsed.values["no-strip-compare"] !== true;
      const includeFlows = parsed.values.flows === true;

      const evalsMod = await import("@belljar/evals");
      const liveRunner = deps.runLiveWebDiagnostic ?? evalsMod.runLiveWebDiagnostic;
      const report = await liveRunner({
        cohort,
        compareAssetStrip,
        includeFlows,
        ...(sitesCheck.value !== undefined ? { maxSites: sitesCheck.value } : {}),
        ...(timeoutCheck.value !== undefined ? { timeoutMs: timeoutCheck.value } : {}),
        ...(outPath ? { outPath } : {}),
      });

      if (jsonOnly) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(evalsMod.formatLiveWebMarkdown(report));
        if (outPath) console.log(`Saved live-web report: ${outPath}`);
      }

      return report.leakedPids.length > 0 ? 1 : 0;
    },
  },
};

export async function runCli(argv: readonly string[], deps: RunCliDependencies = {}): Promise<number> {
  const [command, ...rest] = argv;
  if (!command || command === "-h" || command === "--help") {
    console.log(usage());
    return 0;
  }

  if (command === "help") {
    const [target] = rest;
    if (!target) {
      console.log(usage());
      return 0;
    }
    return runCli([target, "--help"], deps);
  }

  if (command === "browse") return runBrowseCommand(rest);
  if (command === "daemon") {
    if (rest[0] === "status" || rest[0] === "stop") return runLocalDaemonCommand(rest);
    const { runDaemonMain } = await import("@belljar/daemon");
    return runDaemonMain(rest);
  }
  if (command === "router") {
    const { runRouterMain } = await import("@belljar/fleet");
    return runRouterMain(rest);
  }
  if (command === "mcp") return runMcpCommand(rest);

  const spec = LOCAL_COMMANDS[command];
  if (!spec) {
    console.error(`Unknown command: ${command}\n\n${usage()}`);
    return 1;
  }

  const usageText = formatCommandUsage(spec);
  const parsed = parseCommandArgs(rest, spec.options, spec.allowPositionals, usageText);
  if (parsed.kind === "help") {
    console.log(usageText);
    return 0;
  }
  if (parsed.kind === "error") {
    console.error(parsed.message);
    return 1;
  }
  return spec.run(parsed, usageText, deps);
}

if (import.meta.main) {
  const code = await runCli(process.argv.slice(2));
  process.exit(code);
}
