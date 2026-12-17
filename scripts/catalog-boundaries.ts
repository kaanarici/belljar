// SPDX-License-Identifier: Apache-2.0
// Mechanical I01 + I26 conformance checks wired into `scripts/check-boundaries.ts`.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import type { Violation } from "./ast-checks.ts";
import { checkCatalogConformance } from "./catalog-gen.ts";

const SPECIFIER_RE =
  /(?:(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?|import\s*\(\s*|require\s*\(\s*)["']([^"']+)["']/g;

const CLI_CLIENT_ONLY_FILES = new Set([
  "packages/cli/src/browse.ts",
  "packages/cli/src/browse-args.ts",
  "packages/cli/src/browse-wire.ts",
  "packages/cli/src/browse-open.ts",
  "packages/cli/src/mcp.ts",
  "packages/cli/src/mcp-actions.ts",
  "packages/cli/src/mcp-page-tools.ts",
  "packages/cli/src/mcp-registry.ts",
  "packages/cli/src/mcp-tools.ts",
  "packages/cli/src/mcp-transport.ts",
  "packages/cli/src/mcp-yield.ts",
]);

const CLI_CLIENT_ALLOWED_WS = new Set(["contracts", "sdk"]);
const GENERATED_CLIENT_ALLOWED_WS = new Set(["contracts"]);

function lineNumberAt(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i++) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function walkTsFiles(dir: string, out: string[]): void {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir).sort()) {
    if (entry === "node_modules" || entry === "dist" || entry.startsWith(".")) continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) walkTsFiles(full, out);
    else if (st.isFile() && /\.(ts|tsx|mts|cts|js|mjs|cjs)$/.test(entry)) out.push(full);
  }
}

function checkSpecifiers(
  relPath: string,
  text: string,
  allowedWs: ReadonlySet<string>,
  label: string,
  out: Violation[],
): void {
  SPECIFIER_RE.lastIndex = 0;
  for (;;) {
    const m = SPECIFIER_RE.exec(text);
    if (!m) break;
    const spec = m[1] ?? "";
    const ws = /^@belljar\/([^/]+)/.exec(spec);
    if (ws && !allowedWs.has(ws[1] ?? "")) {
      out.push({
        file: relPath,
        line: lineNumberAt(text, m.index),
        detail: `${label} imports forbidden workspace package "${spec}"`,
        repair: `Restrict ${label} imports to: ${[...allowedWs].map((p) => `@belljar/${p}`).join(", ")}.`,
      });
    }
  }
}

function checkPythonSdkBoundaries(
  repoRoot: string,
  clientBoundaryViolations: Violation[],
  bypassViolations: Violation[],
): void {
  const pyRoot = join(repoRoot, "sdks/python");
  if (!existsSync(pyRoot)) return;
  const pyprojectRel = "sdks/python/pyproject.toml";
  const pyprojectAbs = join(repoRoot, pyprojectRel);
  if (!existsSync(pyprojectAbs)) {
    clientBoundaryViolations.push({
      file: pyprojectRel,
      line: 1,
      detail: "Missing sdks/python/pyproject.toml",
      repair: "Provide pyproject.toml declaring zero runtime dependencies (dependencies = []).",
    });
  } else {
    const text = readFileSync(pyprojectAbs, "utf8");
    const depMatch = /^\s*dependencies\s*=\s*(\[[^\]]*\])/m.exec(text);
    const depVal = depMatch?.[1]?.replace(/\s+/g, "") ?? "";
    if (depVal !== "[]") {
      clientBoundaryViolations.push({
        file: pyprojectRel,
        line: depMatch ? lineNumberAt(text, depMatch.index) : 1,
        detail: `Python SDK must declare zero runtime dependencies (found ${depVal || "missing"})`,
        repair: "Set `dependencies = []` in sdks/python/pyproject.toml (stdlib only).",
      });
    }
  }
  const srcDir = join(repoRoot, "sdks/python/src/belljar");
  const pyFiles: string[] = [];
  const walkPy = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir).sort()) {
      if (entry === "__pycache__" || entry.startsWith(".")) continue;
      const full = join(dir, entry);
      const st = statSync(full);
      if (st.isDirectory()) walkPy(full);
      else if (st.isFile() && entry.endsWith(".py")) pyFiles.push(full);
    }
  };
  walkPy(srcDir);
  for (const abs of pyFiles) {
    const rel = relative(repoRoot, abs);
    const text = readFileSync(abs, "utf8");
    const bypass = /\bcall_op\(\s*["'](?:snapshot|watch)["']/.exec(text);
    if (bypass) {
      bypassViolations.push({
        file: rel,
        line: lineNumberAt(text, bypass.index),
        detail: "Direct call_op() bypass for catalog op snapshot/watch in Python SDK",
        repair: "Call generated CatalogClient.snapshot() / CatalogClient.watch() instead.",
      });
    }
    const forbidden = /^\s*(?:from|import)\s+(?:packages|probes)\b/m.exec(text);
    if (forbidden) {
      clientBoundaryViolations.push({
        file: rel,
        line: lineNumberAt(text, forbidden.index),
        detail: `Python SDK imports forbidden repository module (${forbidden[0].trim()})`,
        repair: "Keep sdks/python strictly limited to stdlib and its own belljar package.",
      });
    }
  }
}

function checkGoSdkBoundaries(
  repoRoot: string,
  clientBoundaryViolations: Violation[],
  bypassViolations: Violation[],
): void {
  const goRoot = join(repoRoot, "sdks/go");
  if (!existsSync(goRoot)) return;
  const goModRel = "sdks/go/go.mod";
  const goModAbs = join(repoRoot, goModRel);
  if (!existsSync(goModAbs)) {
    clientBoundaryViolations.push({
      file: goModRel,
      line: 1,
      detail: "Missing sdks/go/go.mod",
      repair: "Provide go.mod declaring zero runtime dependencies (stdlib only).",
    });
  } else {
    const text = readFileSync(goModAbs, "utf8");
    const reqMatch = /^\s*require\b/m.exec(text);
    if (reqMatch) {
      clientBoundaryViolations.push({
        file: goModRel,
        line: lineNumberAt(text, reqMatch.index),
        detail: "Go SDK must declare zero runtime dependencies (found require directive in go.mod)",
        repair: "Remove all require directives from sdks/go/go.mod (stdlib only).",
      });
    }
  }
  const goFiles: string[] = [];
  const walkGo = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir).sort()) {
      if (entry === "testdata" || entry.startsWith(".")) continue;
      const full = join(dir, entry);
      const st = statSync(full);
      if (st.isDirectory()) walkGo(full);
      else if (st.isFile() && entry.endsWith(".go") && !entry.endsWith("_test.go")) goFiles.push(full);
    }
  };
  walkGo(goRoot);
  for (const abs of goFiles) {
    const rel = relative(repoRoot, abs);
    const text = readFileSync(abs, "utf8");
    const bypass = /\bCallOp\([^)]*,\s*"(?:snapshot|watch)"/.exec(text);
    if (bypass) {
      bypassViolations.push({
        file: rel,
        line: lineNumberAt(text, bypass.index),
        detail: "Direct CallOp() bypass for catalog op snapshot/watch in Go SDK",
        repair: "Call generated CatalogClient.Snapshot() / CatalogClient.Watch() instead.",
      });
    }
    const forbidden = /"[^"]*(?:\/packages\/|\/probes\/)[^"]*"/.exec(text);
    if (forbidden) {
      clientBoundaryViolations.push({
        file: rel,
        line: lineNumberAt(text, forbidden.index),
        detail: `Go SDK imports forbidden repository path (${forbidden[0]})`,
        repair: "Keep sdks/go strictly limited to Go stdlib and its own module packages.",
      });
    }
  }
}

export function checkCatalogAndEdgeBoundaries(
  repoRoot: string,
  srcTexts: ReadonlyMap<string, string>,
): {
  catalogViolations: Violation[];
  clientBoundaryViolations: Violation[];
  bypassViolations: Violation[];
  runnerViolations: Violation[];
} {
  const catalogViolations: Violation[] = [];
  const clientBoundaryViolations: Violation[] = [];
  const bypassViolations: Violation[] = [];
  const runnerViolations: Violation[] = [];

  // 1. Frozen 1.0 catalog surface + generated file freshness (catches P06 drifts M2a, M2b, M3, M4, M5, M6).
  for (const problem of checkCatalogConformance(repoRoot)) {
    catalogViolations.push({
      file: "packages/contracts/src/catalog.ts",
      line: 1,
      detail: problem,
      repair: "Run `bun scripts/catalog-gen.ts` or bump the catalog major version for breaking changes.",
    });
  }

  // 2. Client-to-engine boundary (I26): generated SDK clients & ordinary CLI client commands.
  for (const [relPath, text] of srcTexts) {
    if (relPath.startsWith("packages/sdk/src/generated/")) {
      checkSpecifiers(
        relPath,
        text,
        GENERATED_CLIENT_ALLOWED_WS,
        "generated SDK client",
        clientBoundaryViolations,
      );
    } else if (CLI_CLIENT_ONLY_FILES.has(relPath)) {
      checkSpecifiers(relPath, text, CLI_CLIENT_ALLOWED_WS, "CLI client command", clientBoundaryViolations);
    }
  }

  // 3. Route bypass & local-only catalog shortcut checks (I01 + I26).
  const checkPattern = (rel: string, re: RegExp, detail: string, repair: string) => {
    const text = srcTexts.get(rel);
    if (!text) return;
    const match = re.exec(text);
    if (match) {
      bypassViolations.push({ file: rel, line: lineNumberAt(text, match.index), detail, repair });
    }
  };

  checkPattern(
    "packages/contracts/src/session-capabilities.ts",
    /\bwatch\s*:\s*"[^"]*l[^"]*"/,
    'Catalog operation "watch" is marked local-only ("l") in session-capabilities.ts',
    'Remove "l" from watch capability rule so watch runs through the generated catalog across all tiers.',
  );
  checkPattern(
    "packages/contracts/src/http-v1.ts",
    /\bcase\s+"(?:snapshot|watch)"\s*:/,
    "Handwritten snapshot/watch case in http-v1.ts bypasses generated validateCatalogOpInput",
    "Route snapshot and watch validation through generated validateCatalogOpInput().",
  );
  checkPattern(
    "packages/daemon/src/ops.ts",
    /\bcase\s+"(?:snapshot|watch)"\s*:/,
    "Handwritten snapshot/watch switch branch in daemon/src/ops.ts bypasses CatalogDispatcher",
    "Dispatch catalog ops through CatalogDispatcher and runtimeCatalogHandlers.",
  );
  checkPattern(
    "packages/daemon/src/ops.ts",
    /STATE_VIEW_OPS\s*=\s*new Set[^(]*\([^)]*"(?:snapshot|watch)"/,
    "Catalog op snapshot/watch listed in STATE_VIEW_OPS (forces full-state serialization)",
    "Keep snapshot and watch out of STATE_VIEW_OPS; use explicit controlTrace for state export.",
  );
  checkPattern(
    "packages/cli/src/mcp-page-tools.ts",
    /\bname\s*:\s*"browser_(?:snapshot|watch)"/,
    "Handwritten MCP schema for browser_snapshot/browser_watch bypasses generated CATALOG_MCP_TOOLS",
    "Build browser_snapshot and browser_watch tool definitions from generated CATALOG_MCP_TOOLS.",
  );
  checkPattern(
    "packages/sdk/src/session-ops.ts",
    /control\.callOp\(\s*"(?:snapshot|watch)"/,
    "Direct control.callOp() bypass for catalog op snapshot/watch in session-ops.ts",
    "Call generated CatalogClient.snapshot() / CatalogClient.watch() instead.",
  );
  for (const [rel, text] of srcTexts) {
    if (!rel.startsWith("packages/sdk/src/") && !rel.startsWith("packages/cli/src/")) continue;
    const localRefusal =
      /UnsupportedRemoteOperationError\(\s*["'`](?:snapshot|watch)["'`]|watch\(\) is not supported on remote/g;
    const m = localRefusal.exec(text);
    if (m) {
      bypassViolations.push({
        file: rel,
        line: lineNumberAt(text, m.index),
        detail: "Local-only shortcut or remote refusal for catalog operation (snapshot/watch)",
        repair: "Route snapshot and watch through generated CatalogClient on both local and remote tiers.",
      });
    }
  }

  // 4. Independent evaluation runner isolation (I26): bench/arch-suite core must never import @belljar/* or packages/*.
  const runnerFiles: string[] = [];
  const runTs = join(repoRoot, "bench/arch-suite/run.ts");
  if (existsSync(runTs)) runnerFiles.push(runTs);
  walkTsFiles(join(repoRoot, "bench/arch-suite/src"), runnerFiles);
  for (const abs of runnerFiles) {
    const relPath = relative(repoRoot, abs);
    const text = readFileSync(abs, "utf8");
    SPECIFIER_RE.lastIndex = 0;
    for (;;) {
      const m = SPECIFIER_RE.exec(text);
      if (!m) break;
      const spec = m[1] ?? "";
      if (spec.startsWith("@belljar/") || /(?:^|\/)packages\//.test(spec)) {
        runnerViolations.push({
          file: relPath,
          line: lineNumberAt(text, m.index),
          detail: `Independent benchmark runner imports candidate module "${spec}"`,
          repair:
            "Keep bench/arch-suite/src and run.ts free of @belljar/* and packages/* imports (use adapters/).",
        });
      }
    }
  }

  checkPythonSdkBoundaries(repoRoot, clientBoundaryViolations, bypassViolations);
  checkGoSdkBoundaries(repoRoot, clientBoundaryViolations, bypassViolations);

  return { catalogViolations, clientBoundaryViolations, bypassViolations, runnerViolations };
}
