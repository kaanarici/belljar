// SPDX-License-Identifier: Apache-2.0
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { LiveCohort, runLive } from "@belljar/evals";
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

const REPORT_OPTIONS = {
  json: flag("Emit JSON report"),
  out: option("<path>", "Write JSON report to file"),
};

function printReport(parsed: ParsedCliArgs, report: unknown, markdown: string): void {
  const json = JSON.stringify(report, null, 2);
  const out = getTrimmedString(parsed.values.out);
  if (out) {
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, `${json}\n`);
  }
  console.log(parsed.values.json === true ? json : markdown);
}

export interface RunCliDependencies {
  runLive?: typeof runLive;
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
      "timeout-ms": option("<ms>", "Navigation timeout in milliseconds (default: 15000)"),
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
      "golden-mode": option("<headless-new|headed>", "Reference Chrome mode (default: headless-new)"),
      ...REPORT_OPTIONS,
    },
    run: async (parsed) => {
      const mode = getTrimmedString(parsed.values["golden-mode"]) ?? "headless-new";
      if (mode !== "headless-new" && mode !== "headed") {
        console.error(`Invalid --golden-mode: "${mode}" (expected headless-new|headed)`);
        return 1;
      }
      const { runOracle } = await import("@belljar/evals");
      const { formatOracleMarkdown, hasStrictFailures } = await import("@belljar/oracle");
      const report = await runOracle(mode);
      printReport(parsed, report, formatOracleMarkdown(report));
      if (parsed.values.strict !== true || (!hasStrictFailures(report) && report.leakedPids.length === 0))
        return 0;
      console.error("STRICT ORACLE FAILURE: fidelity diffs or leaked PIDs detected.");
      return 1;
    },
  },
  eval: {
    name: "eval",
    usageLine: "eval [options]",
    summary: "Run the Tier-1 determinism and browser torture evaluation suite.",
    allowPositionals: false,
    options: REPORT_OPTIONS,
    run: async (parsed) => {
      const { formatTortureMarkdown, runTorture } = await import("@belljar/evals");
      const report = await runTorture();
      printReport(parsed, report, formatTortureMarkdown(report));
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
      baseline: option("<path>", "Compare against an earlier --out report"),
      ...REPORT_OPTIONS,
    },
    run: async (parsed) => {
      const iterations = parseIntFlag(parsed, "iterations");
      if (!iterations.ok) {
        console.error(iterations.error);
        return 1;
      }
      const { formatBenchMarkdown, runBenchmark } = await import("@belljar/evals");
      const report = await runBenchmark({
        iterations: iterations.value,
        baselinePath: getTrimmedString(parsed.values.baseline),
      });
      printReport(parsed, report, formatBenchMarkdown(report));
      return report.passed ? 0 : 1;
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
      ...REPORT_OPTIONS,
    },
    run: async (parsed, _usageText, deps) => {
      const cohort = getTrimmedString(parsed.values.cohort) ?? "direct";
      const sites = parseIntFlag(parsed, "sites");
      const timeout = parseIntFlag(parsed, "timeout-ms");
      const error =
        cohort !== "direct" && cohort !== "isp" && cohort !== "residential"
          ? `Invalid --cohort: "${cohort}" (expected direct|isp|residential)`
          : !sites.ok
            ? sites.error
            : !timeout.ok
              ? timeout.error
              : undefined;
      if (error || !sites.ok || !timeout.ok) {
        console.error(error);
        return 1;
      }
      const { formatLiveMarkdown, runLive } = await import("@belljar/evals");
      const report = await (deps.runLive ?? runLive)({
        cohort: cohort as LiveCohort,
        maxSites: sites.value,
        timeoutMs: timeout.value,
        compareAssetStrip: parsed.values["no-strip-compare"] !== true,
        includeFlows: parsed.values.flows === true,
      });
      printReport(parsed, report, formatLiveMarkdown(report));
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
