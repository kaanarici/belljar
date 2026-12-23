#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { runLive } from "@belljar/evals";
import SKILL from "../../../skills/belljar/SKILL.md" with { type: "text" };
import { runBrowse } from "./browse.ts";
import {
  type Answer,
  type Command,
  EXIT_ERROR,
  EXIT_OK,
  type Flags,
  flag,
  helpOf,
  option,
  runCommand,
} from "./command.ts";
import { DOCTOR } from "./doctor.ts";
import { LOCAL_DAEMON } from "./local-daemon.ts";
import { MCP } from "./mcp.ts";
import { OPEN } from "./open-command.ts";
import { TRACE } from "./trace-command.ts";
import { VIEW } from "./view.ts";

const HELP = [
  "belljar <command> [options]",
  "",
  "Start here:",
  "  belljar open https://news.ycombinator.com     print a page",
  "  belljar browse --help                         click, fill in, download, one command at a time",
  "  belljar skill                                 the same for agents",
  "",
  "Commands:",
  "  doctor                  Check Chrome, cold launch, deny-all egress, and process reaping",
  "  fetch <url> --allow <o> Fetch a URL to Markdown, text, HTML, or JSON without Chrome",
  "  open <url>              Print a page as text, from a browser that is gone afterwards",
  "  browse <command>        A browser that stays open between commands: open, snapshot, click, fill, close",
  "  mcp [--allow <o>]       Serve browser tools over MCP (stdio, or loopback HTTP with --http)",
  "  view <trace>            Render a .belljartrace, receipts JSON, or remote leaseHandle[:traceId] as HTML",
  "  trace <sub> <file>      Compile or deterministically replay a signed .belljartrace (compile, replay)",
  "  skill                   Print the Belljar agent skill (SKILL.md)",
  "  daemon status|stop      Inspect or stop the local daemon that browse auto-starts",
  "  profile import          Copy logins from a Chrome profile on this machine into a saved login",
  "  workspace <sub> <id>    Persistent files (ls, put, get, rm, delete) that browse open --workspace mounts",
  "  extension <sub>         Confined MV3 extensions (ls, upload, inspect, rm) that browse open --extension-id loads",
  "  audit ls                Who did what on a daemon or router",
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

export interface RunCliDependencies {
  readonly runLive?: typeof runLive;
}

const REPORT_OPTIONS = {
  json: flag("Emit JSON report"),
  out: option("<path>", "Write JSON report to file"),
};
function reported(flags: Flags, report: unknown, text: string, hasPassed: boolean): Answer {
  const out = flags.text("out");
  if (out) {
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
  }
  return { payload: report, text, exitCode: hasPassed ? EXIT_OK : EXIT_ERROR };
}

/** What starts quickly is here; the rest is loaded when it is asked for. */
const COMMANDS: Readonly<Record<string, (deps: RunCliDependencies) => Command | Promise<Command>>> = {
  doctor: () => DOCTOR,
  open: () => OPEN,
  mcp: () => MCP,
  view: () => VIEW,
  trace: () => TRACE,
  fetch: async () => (await import("./fetch-command.ts")).FETCH,
  profile: async () => (await import("./profile-command.ts")).PROFILE,
  workspace: async () => (await import("./server-commands.ts")).WORKSPACE,
  extension: async () => (await import("./server-commands.ts")).EXTENSION,
  audit: async () => (await import("./server-commands.ts")).AUDIT,
  skill: () => ({
    usage: "skill",
    summary:
      "Print the Belljar agent skill. Install it with: mkdir -p .agents/skills/belljar && belljar skill > .agents/skills/belljar/SKILL.md",
    run: async () => ({ text: SKILL.replace(/\n$/, "") }),
  }),
  oracle: () => ({
    usage: "oracle [options]",
    summary: "Run the Golden Reference Oracle fidelity suite against stock Chrome.",
    options: {
      strict: flag("Exit non-zero on fidelity diffs or leaked PIDs"),
      "golden-mode": option("<headless-new|headed>", "Reference Chrome mode (default: headless-new)"),
      ...REPORT_OPTIONS,
    },
    async run(_args, flags) {
      const mode = flags.oneOf("golden-mode", ["headless-new", "headed"]);
      const { runOracle } = await import("@belljar/evals");
      const { formatOracleMarkdown, hasStrictFailures } = await import("@belljar/oracle");
      const report = await runOracle(mode);
      const isExact = !hasStrictFailures(report) && !report.leakedPids.length;
      const hasPassed = isExact || !flags.on("strict");
      if (!hasPassed) console.error("STRICT ORACLE FAILURE: fidelity diffs or leaked PIDs detected.");
      return reported(flags, report, formatOracleMarkdown(report), hasPassed);
    },
  }),
  eval: () => ({
    usage: "eval [options]",
    summary: "Run the Tier-1 determinism and browser torture evaluation suite.",
    options: REPORT_OPTIONS,
    async run(_args, flags) {
      const { formatTortureMarkdown, runTorture } = await import("@belljar/evals");
      const report = await runTorture();
      return reported(flags, report, formatTortureMarkdown(report), report.allPassed);
    },
  }),
  bench: () => ({
    usage: "bench [options]",
    summary: "Run the full Belljar latency and reliability benchmark suite.",
    options: {
      iterations: option("<n>", "Benchmark iterations (default: 5)"),
      baseline: option("<path>", "Compare against an earlier --out report"),
      ...REPORT_OPTIONS,
    },
    async run(_args, flags) {
      const [iterations, baselinePath] = [flags.whole("iterations"), flags.text("baseline")];
      const { formatBenchMarkdown, runBenchmark } = await import("@belljar/evals");
      const report = await runBenchmark({ iterations, baselinePath });
      return reported(flags, report, formatBenchMarkdown(report), report.passed);
    },
  }),
  "bench-live": (deps) => ({
    usage: "bench-live [options]",
    summary: "Run the live public-web diagnostic panel.",
    options: {
      cohort: option("<direct|isp|residential>", "Egress cohort (default: direct)"),
      sites: option("<n>", "Limit number of sites tested"),
      flows: flag("Include multi-step flow diagnostics"),
      "no-strip-compare": flag("Skip paired asset-strip comparison"),
      "timeout-ms": option("<ms>", "Per-site navigation timeout in ms"),
      ...REPORT_OPTIONS,
    },
    async run(_args, flags) {
      const options = {
        cohort: flags.oneOf("cohort", ["direct", "isp", "residential"]),
        maxSites: flags.whole("sites"),
        timeoutMs: flags.whole("timeout-ms"),
        compareAssetStrip: !flags.on("no-strip-compare"),
        includeFlows: flags.on("flows"),
      };
      const { formatLiveMarkdown, runLive } = await import("@belljar/evals");
      const report = await (deps.runLive ?? runLive)(options);
      return reported(flags, report, formatLiveMarkdown(report), !report.leakedPids.length);
    },
  }),
};

export async function runCli(
  [name = "help", ...argv]: readonly string[],
  deps: RunCliDependencies = {},
): Promise<number> {
  if (name === "help" && argv.length) return runCli([argv[0] ?? "", "--help"], deps);
  if (["help", "-h", "--help"].includes(name)) {
    console.log(HELP);
    return EXIT_OK;
  }
  if (name === "browse") return runBrowse(argv);
  if (name === "router") return (await import("@belljar/fleet")).runRouterMain(argv);
  const isLocal = name === "daemon" && ["status", "stop"].includes(argv[0] ?? "");
  if (name === "daemon" && !isLocal) return (await import("@belljar/daemon")).runDaemonMain(argv);
  const command = isLocal ? LOCAL_DAEMON : Object.hasOwn(COMMANDS, name) && (await COMMANDS[name]?.(deps));
  if (command) return runCommand(command, argv, helpOf(command));
  console.error(`Unknown command: ${name}\n\n${HELP}`);
  return EXIT_ERROR;
}

if (import.meta.main) {
  // The proxy of the shell is for other machines, not for a daemon on this one.
  const { NO_PROXY = "", no_proxy = NO_PROXY } = process.env;
  process.env.no_proxy = process.env.NO_PROXY = `127.0.0.1,localhost,${no_proxy}`;
  process.exit(await runCli(process.argv.slice(2)));
}
