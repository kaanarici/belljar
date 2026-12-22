// SPDX-License-Identifier: Apache-2.0
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { runLiveWebDiagnostic } from "@belljar/evals";
import type { GoldenMode } from "@belljar/oracle";
import EMBEDDED_SKILL_TEXT from "../../../skills/belljar/SKILL.md" with { type: "text" };
import {
  type CliCommandSpec,
  flag,
  formatCommandUsage,
  getTrimmedString,
  option,
  type ParsedCliArgs,
  parseCommandArgs,
} from "./args.ts";
import { runBrowseCommand } from "./browse.ts";
import { runLocalDaemonCommand } from "./browse-daemon.ts";
import { runDoctor } from "./doctor.ts";
import { runMcpCommand } from "./mcp.ts";
import { parseIntFlag, runOpenCommand } from "./open-command.ts";
import { STEALTH_SESSION_CLI_OPTIONS } from "./stealth-flags.ts";
import { resolveViewTraceSource, runTraceCommand } from "./trace-command.ts";
import { writeTimelineHtmlFromText } from "./view.ts";

export { chromeFlavorWarning } from "./doctor.ts";

/** The agent skill shipped at the repo root; `mkdir -p .agents/skills/belljar && belljar skill > .agents/skills/belljar/SKILL.md` installs it. */
export const SKILL_PATH = resolve(import.meta.dir, "../../../skills/belljar/SKILL.md");

function usage(): string {
  return [
    "belljar <command> [options]",
    "",
    "Commands:",
    "  doctor                  Check Chrome, cold launch, deny-all egress, and process reaping",
    "  fetch <url> --allow <o> Fetch a URL to Markdown, text, HTML, or JSON without Chrome",
    "  open <url> --allow <o>  Open a URL in a single-use browser and print its snapshot",
    "  browse <subcommand>     Stateful session: open, goto, snapshot, click, fill, act, tabs, handoff, resume, close",
    "  mcp [--allow <o>]       Serve browser tools over MCP (stdio, or loopback HTTP with --http)",
    "  view <trace>            Render a .belljartrace, receipts JSON, or remote leaseHandle[:traceId] as HTML",
    "  trace <sub> <file>      Compile or deterministically replay a signed .belljartrace (compile, replay)",
    "  skill                   Print the Belljar agent skill (SKILL.md)",
    "  daemon status|stop      Inspect or stop the local daemon that browse auto-starts",
    "  workspace <sub> <id>    Persistent files (ls, put, get, rm, delete) that browse open --workspace mounts",
    "  extension <sub>         Confined MV3 extensions (ls, upload, inspect, rm) that browse open --extension-id loads",
    "  audit <sub> [options]   Query, export, or cryptographically verify tamper-evident audit logs (ls, export, verify)",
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

export function readSkill(path?: string): { ok: true; text: string } | { ok: false; error: string } {
  if (path === undefined) {
    if (EMBEDDED_SKILL_TEXT.length === 0) {
      return {
        ok: false,
        error: "Embedded Belljar skill (skills/belljar/SKILL.md) is missing or empty.",
      };
    }
    return { ok: true, text: EMBEDDED_SKILL_TEXT };
  }
  if (!existsSync(path)) {
    return {
      ok: false,
      error: `Belljar skill not found at ${path}. Run this from a Belljar checkout that includes skills/belljar/SKILL.md.`,
    };
  }
  return { ok: true, text: readFileSync(path, "utf8") };
}

function writeJsonOut(outPath: string | undefined, payload: unknown): void {
  if (!outPath) return;
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`);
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
      json: flag("Emit JSON diagnostics"),
      managed: flag("Require the managed Linux netns helper before launching Chrome"),
    },
    run: (parsed) =>
      runDoctor({ jsonOnly: parsed.values.json === true, managed: parsed.values.managed === true }),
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
      "timeout-ms": option("<ms>", "Navigation timeout in milliseconds (default: 30000)"),
      ...STEALTH_SESSION_CLI_OPTIONS,
      json: flag("Emit JSON output"),
    },
    run: (parsed, usageText) => runOpenCommand(parsed, usageText),
  },
  view: {
    name: "view",
    usageLine: "view <trace.belljartrace|receipts.json|leaseHandle[:traceId]> [options]",
    summary:
      "Render a .belljartrace NDJSON file, receipts JSON export, or verified remote lease trace as a self-contained HTML timeline.",
    allowPositionals: true,
    options: {
      out: option("<path>", "Write HTML here (default: a temp .html file)"),
      endpoint: option("<url>", "Remote daemon or router URL (or BELLJAR_ENDPOINT)"),
      "api-key-file": option("<path>", "API key file for --endpoint (or BELLJAR_API_KEY_FILE)"),
    },
    run: async (parsed, usageText) => {
      const [input, ...extra] = parsed.positionals;
      if (!input || extra.length > 0) {
        console.error(`Expected exactly one input file or lease handle.\n\n${usageText}`);
        return 1;
      }
      try {
        const source = await resolveViewTraceSource(input, {
          endpoint: getTrimmedString(parsed.values.endpoint),
          apiKeyFile: getTrimmedString(parsed.values["api-key-file"]),
        });
        console.log(
          writeTimelineHtmlFromText(source.ndjson, source.label, getTrimmedString(parsed.values.out)),
        );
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
      strict: flag("Exit non-zero on fidelity diffs or leaked PIDs"),
      json: flag("Emit JSON report"),
      "no-bench": flag("Skip the warm-pool latency microbenchmark"),
      "golden-mode": option("<headless-new|headed>", "Reference Chrome mode (default: headless-new)"),
      out: option("<path>", "Write JSON report to file"),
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
      json: flag("Emit JSON report"),
      out: option("<path>", "Write JSON report to file"),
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
      iterations: option("<n>", "Benchmark iterations (default: 5)"),
      baseline: option("<path>", "Compare against baseline benchmark JSON"),
      out: option("<path>", "Write JSON report to file"),
      json: flag("Emit JSON report"),
    },
    run: async (parsed) => {
      const jsonOnly = parsed.values.json === true;
      const outPath = getTrimmedString(parsed.values.out);
      const baselinePath = getTrimmedString(parsed.values.baseline);
      const iterCheck = parseIntFlag(parsed, "iterations");
      if (!iterCheck.ok) {
        console.error(iterCheck.error);
        return 1;
      }
      const iterations = iterCheck.value ?? 5;
      const { benchmarkPassed, formatBenchMarkdown, runBenchmark } = await import("@belljar/evals");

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

      return benchmarkPassed(report) ? 0 : 1;
    },
  },
  "bench-live": {
    name: "bench-live",
    usageLine: "bench-live [options]",
    summary: "Run the live public-web diagnostic panel.",
    allowPositionals: false,
    options: {
      cohort: option("<direct|isp|residential>", "Egress cohort (default: direct)"),
      sites: option("<n>", "Limit number of sites tested"),
      flows: flag("Include multi-step flow diagnostics"),
      "no-strip-compare": flag("Skip paired asset-strip comparison"),
      "timeout-ms": option("<ms>", "Per-site navigation timeout in ms"),
      out: option("<path>", "Write JSON report to file"),
      json: flag("Emit JSON report"),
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
      const sitesCheck = parseIntFlag(parsed, "sites");
      if (!sitesCheck.ok) {
        console.error(sitesCheck.error);
        return 1;
      }
      const timeoutCheck = parseIntFlag(parsed, "timeout-ms");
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
  if (command === "fetch") return (await import("./fetch-command.ts")).runFetchCommand(rest);
  if (command === "profile") return (await import("./profile-command.ts")).runProfileCommand(rest);
  if (command === "workspace") return (await import("./workspace-command.ts")).runWorkspaceCommand(rest);
  if (command === "extension") return (await import("./extension-command.ts")).runExtensionCommand(rest);
  if (command === "audit") return (await import("./audit-command.ts")).runAuditCommand(rest);
  if (command === "trace") return runTraceCommand(rest);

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
