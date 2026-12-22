// SPDX-License-Identifier: Apache-2.0
// Mechanical I01 + I26 conformance checks wired into `scripts/check-boundaries.ts`.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import type { Violation } from "./ast-checks.ts";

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

function lineNumberAt(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i++) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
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

function checkPythonSdkBoundaries(repoRoot: string, clientBoundaryViolations: Violation[]): void {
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
    const forbidden = /^\s*(?:from|import)\s+packages\b/m.exec(text);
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

function checkGoSdkBoundaries(repoRoot: string, clientBoundaryViolations: Violation[]): void {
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
    const forbidden = /"[^"]*\/packages\/[^"]*"/.exec(text);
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

/** Client code stays a client: CLI session commands use the SDK only, Python and Go need no packages. */
export function checkClientBoundaries(repoRoot: string, srcTexts: ReadonlyMap<string, string>): Violation[] {
  const violations: Violation[] = [];
  for (const [relPath, text] of srcTexts) {
    if (CLI_CLIENT_ONLY_FILES.has(relPath)) {
      checkSpecifiers(relPath, text, CLI_CLIENT_ALLOWED_WS, "CLI client command", violations);
    }
  }
  // The benchmark runner that compares products must not import this one.
  for (const file of new Bun.Glob("bench/arch-suite/{run.ts,src/**/*.ts}").scanSync(repoRoot)) {
    const text = readFileSync(join(repoRoot, file), "utf8");
    checkSpecifiers(file, text, new Set(), "benchmark runner", violations);
  }
  checkPythonSdkBoundaries(repoRoot, violations);
  checkGoSdkBoundaries(repoRoot, violations);
  return violations;
}
