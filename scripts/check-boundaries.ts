// SPDX-License-Identifier: Apache-2.0
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import {
  checkCliStartupImports,
  checkEmptyCatchRatchet,
  checkFileSizeRatchet,
  checkFunctionRatchet,
  countLines,
  type EmptyCatchRatchet,
  type FileSizeRatchet,
  type FunctionRatchet,
  findPrimitiveOwnerViolations,
  type Violation,
} from "./ast-checks.ts";
import { checkCatalogAndEdgeBoundaries } from "./catalog-boundaries.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");
const PACKAGES_DIR = join(REPO_ROOT, "packages");
const TESTS_DIR = join(REPO_ROOT, "tests");
const SELF_REL_PATH = "scripts/check-boundaries.ts";

const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs"]);
const L2_SIBLINGS = new Set(["bridge", "oracle", "runtime", "sandbox"]);
const FORBIDDEN_LOCKFILES = ["package-lock.json", "yarn.lock"] as const;
const PROCESS_EXIT_ALLOWLIST = new Set([
  "packages/cli/src/cli.ts",
  "packages/daemon/src/main.ts",
  "packages/daemon/src/factory.ts",
  "packages/fleet/src/main.ts",
  "packages/engine/src/bench.ts",
]);
const RUNTIME_ENABLE_ALLOWLIST = new Set([
  "packages/engine/src/cdp.ts",
  "packages/bridge/src/policy.ts",
  "packages/bridge/src/cdp-gateway.ts",
  "packages/evals/src/torture/scenarios/11-cdp-bridge.ts",
]);
const CLI_ENTRY = "packages/cli/src/cli.ts";
const readJson = <T>(rel: string): T => JSON.parse(readFileSync(join(REPO_ROOT, rel), "utf8")) as T;
const FILE_SIZE_RATCHET = readJson<FileSizeRatchet>("scripts/file-size-ratchet.json");
const FUNCTION_RATCHET = readJson<FunctionRatchet>("scripts/function-ratchet.json");
const EMPTY_CATCH_RATCHET = readJson<EmptyCatchRatchet>("scripts/empty-catch-ratchet.json");

const TEST_FILE_RE = /\.(test|spec)\.(ts|tsx|mts|cts|js|mjs|cjs)$/;
const SPECIFIER_RE =
  /(?:(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?|import\s*\(\s*|require\s*\(\s*)["']([^"']+)["']/g;
const CROSS_PKG_REL_SRC_RE = /^\.\.\/\.\.\/[^/]+\/src(?:\/|$)/;
const TESTS_DEEP_SRC_RE = /(?:^|\/)packages\/[^/]+\/src(?:\/|$)/;
const WORKSPACE_SPEC_RE = /^@belljar\/([^/]+)(?:\/(.*))?$/;
const COMMENT_BAN_RE = /@ts-ignore|@ts-nocheck|@ts-expect-error|biome-ignore|eslint-disable/g;
const ANY_BAN_RE = /\bas\s+any\b|:\s*any\b/g;
const PROCESS_EXIT_RE = /\bprocess\.exit\s*\(/g;
const EXPORT_STAR_RE = /\bexport\s+\*/g;
const RUNTIME_ENABLE_RE = /["'`]Runtime\.enable["'`]/g;
const BARREL_TEST_SYMBOL_RE = /\b(createMock[A-Za-z0-9_]*|Mock[A-Za-z0-9_]*|runWarmPoolBenchmark)\b/g;
const FORBIDDEN_HYGIENE_PATTERNS: ReadonlyArray<{ label: string; re: RegExp }> = [
  { label: "hardcoded local macOS user path", re: /\/Users\/[A-Za-z0-9._-]+\//g },
  { label: "hardcoded local Linux user path", re: /\/home\/[A-Za-z0-9._-]+\//g },
];

interface SourceMasks {
  codeWithoutComments: string;
  codeOnly: string;
  commentsOnly: string;
}

function lineNumberAt(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i++) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function walkFiles(dir: string, out: string[]): void {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir).sort()) {
    if (entry === "node_modules" || entry === "dist" || entry.startsWith(".")) continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      walkFiles(full, out);
    } else if (st.isFile()) {
      const dot = entry.lastIndexOf(".");
      if (dot !== -1 && SOURCE_EXTENSIONS.has(entry.slice(dot))) {
        out.push(full);
      }
    }
  }
}

/**
 * Splits TS/JS source into three line-aligned masks so comment directives and
 * code tokens can be scanned independently without string/comment false positives.
 */
function scanSourceMasks(source: string): SourceMasks {
  const n = source.length;
  const withoutComments: string[] = [];
  const codeOnly: string[] = [];
  const commentsOnly: string[] = [];

  const pushBothCode = (ch: string): void => {
    withoutComments.push(ch);
    codeOnly.push(ch);
    commentsOnly.push(ch === "\n" ? "\n" : " ");
  };
  const pushStringChar = (ch: string): void => {
    withoutComments.push(ch);
    codeOnly.push(ch === "\n" ? "\n" : " ");
    commentsOnly.push(ch === "\n" ? "\n" : " ");
  };
  const pushCommentChar = (ch: string): void => {
    withoutComments.push(ch === "\n" ? "\n" : " ");
    codeOnly.push(ch === "\n" ? "\n" : " ");
    commentsOnly.push(ch);
  };

  let i = 0;
  let mode: "code" | "line_comment" | "block_comment" | "single" | "double" | "template" | "regex" = "code";
  let inRegexClass = false;
  let lastToken = "";
  let prevWasIdent = false;
  const templateBraceStack: number[] = [];
  const REGEX_PREV_KEYWORDS = new Set([
    "return",
    "case",
    "throw",
    "in",
    "of",
    "typeof",
    "void",
    "delete",
    "new",
    "yield",
    "await",
    "else",
    "do",
  ]);
  const REGEX_PREV_CHARS = new Set([
    "",
    "(",
    "[",
    "{",
    ",",
    ";",
    ":",
    "=",
    "!",
    "?",
    "&",
    "|",
    "^",
    "~",
    "+",
    "-",
    "*",
    "%",
    "<",
    ">",
  ]);
  const isIdentChar = (c: string): boolean => /[A-Za-z0-9_$]/.test(c);

  while (i < n) {
    const ch = source[i] ?? "";
    const next = source[i + 1] ?? "";

    if (mode === "line_comment") {
      pushCommentChar(ch);
      if (ch === "\n") mode = "code";
      i += 1;
      continue;
    }

    if (mode === "block_comment") {
      if (ch === "*" && next === "/") {
        pushCommentChar("*");
        pushCommentChar("/");
        mode = "code";
        i += 2;
        continue;
      }
      pushCommentChar(ch);
      i += 1;
      continue;
    }

    if (mode === "regex") {
      if (ch === "\\" && i + 1 < n) {
        pushStringChar(ch);
        pushStringChar(next);
        i += 2;
        continue;
      }
      if (ch === "[") inRegexClass = true;
      else if (ch === "]") inRegexClass = false;
      pushStringChar(ch);
      if (ch === "/" && !inRegexClass) {
        mode = "code";
        lastToken = "/";
        prevWasIdent = false;
      } else if (ch === "\n") {
        mode = "code";
        inRegexClass = false;
      }
      i += 1;
      continue;
    }

    if (mode === "single" || mode === "double") {
      const quote = mode === "single" ? "'" : '"';
      if (ch === "\\" && i + 1 < n) {
        pushStringChar(ch);
        pushStringChar(next);
        i += 2;
        continue;
      }
      pushStringChar(ch);
      if (ch === quote) {
        mode = "code";
        lastToken = quote;
        prevWasIdent = false;
      }
      i += 1;
      continue;
    }

    if (mode === "template") {
      if (ch === "\\" && i + 1 < n) {
        pushStringChar(ch);
        pushStringChar(next);
        i += 2;
        continue;
      }
      if (ch === "`") {
        pushStringChar(ch);
        mode = "code";
        lastToken = "`";
        prevWasIdent = false;
        i += 1;
        continue;
      }
      if (ch === "$" && next === "{") {
        pushStringChar("$");
        pushStringChar("{");
        templateBraceStack.push(0);
        mode = "code";
        lastToken = "{";
        prevWasIdent = false;
        i += 2;
        continue;
      }
      pushStringChar(ch);
      i += 1;
      continue;
    }

    // mode === "code"
    if (ch === "/" && next === "/") {
      pushCommentChar("/");
      pushCommentChar("/");
      mode = "line_comment";
      i += 2;
      continue;
    }
    if (ch === "/" && next === "*") {
      pushCommentChar("/");
      pushCommentChar("*");
      mode = "block_comment";
      i += 2;
      continue;
    }
    if (ch === "/" && (prevWasIdent ? REGEX_PREV_KEYWORDS.has(lastToken) : REGEX_PREV_CHARS.has(lastToken))) {
      pushStringChar(ch);
      mode = "regex";
      inRegexClass = false;
      i += 1;
      continue;
    }
    if (ch === "'") {
      pushStringChar(ch);
      mode = "single";
      i += 1;
      continue;
    }
    if (ch === '"') {
      pushStringChar(ch);
      mode = "double";
      i += 1;
      continue;
    }
    if (ch === "`") {
      pushStringChar(ch);
      mode = "template";
      i += 1;
      continue;
    }
    if (ch === "{" && templateBraceStack.length > 0) {
      const top = templateBraceStack.length - 1;
      templateBraceStack[top] = (templateBraceStack[top] ?? 0) + 1;
      pushBothCode(ch);
      lastToken = "{";
      prevWasIdent = false;
      i += 1;
      continue;
    }
    if (ch === "}" && templateBraceStack.length > 0) {
      const top = templateBraceStack.length - 1;
      const depth = templateBraceStack[top] ?? 0;
      if (depth === 0) {
        templateBraceStack.pop();
        pushStringChar(ch);
        mode = "template";
      } else {
        templateBraceStack[top] = depth - 1;
        pushBothCode(ch);
        lastToken = "}";
        prevWasIdent = false;
      }
      i += 1;
      continue;
    }

    if (isIdentChar(ch)) {
      let end = i + 1;
      while (end < n && isIdentChar(source[end] ?? "")) end += 1;
      const ident = source.slice(i, end);
      for (let k = i; k < end; k++) {
        pushBothCode(source[k] ?? "");
      }
      lastToken = ident;
      prevWasIdent = true;
      i = end;
      continue;
    }

    pushBothCode(ch);
    if (!/\s/.test(ch)) {
      lastToken = ch;
      prevWasIdent = false;
    }
    i += 1;
  }

  return {
    codeWithoutComments: withoutComments.join(""),
    codeOnly: codeOnly.join(""),
    commentsOnly: commentsOnly.join(""),
  };
}

interface PackageMeta {
  name: string;
  deps: string[];
  depSet: Set<string>;
  exportsMap: Map<string, string>;
}

const packagesMeta = new Map<string, PackageMeta>();
const l2Violations: Violation[] = [];
const runtimeDepViolations: Violation[] = [];
const bunOnlyViolations: Violation[] = [];

// Root package.json zero-runtime-deps check
const rootPkgJsonPath = join(REPO_ROOT, "package.json");
const rootPkgRaw = JSON.parse(readFileSync(rootPkgJsonPath, "utf8")) as {
  dependencies?: Record<string, string>;
};
for (const dep of Object.keys(rootPkgRaw.dependencies ?? {}).sort()) {
  runtimeDepViolations.push({
    file: "package.json",
    line: 1,
    detail: `Root package.json declares runtime dependency "${dep}"`,
    repair: "Remove runtime dependencies from root package.json (zero runtime npm dependencies).",
  });
}

// Bun-only lockfile check
for (const lockfile of FORBIDDEN_LOCKFILES) {
  if (existsSync(join(REPO_ROOT, lockfile))) {
    bunOnlyViolations.push({
      file: lockfile,
      line: 1,
      detail: `Forbidden non-Bun lockfile "${lockfile}"`,
      repair: `Delete ${lockfile} and manage dependencies exclusively with Bun (bun.lock).`,
    });
  }
}

for (const pkgDir of readdirSync(PACKAGES_DIR).sort()) {
  const pkgPath = join(PACKAGES_DIR, pkgDir);
  if (!statSync(pkgPath).isDirectory()) continue;
  const pkgJsonPath = join(pkgPath, "package.json");
  const raw = JSON.parse(readFileSync(pkgJsonPath, "utf8")) as {
    dependencies?: Record<string, string>;
    exports?: Record<string, string | { default?: string; types?: string }>;
  };
  const allDepKeys = Object.keys(raw.dependencies ?? {}).sort();
  for (const dep of allDepKeys) {
    if (!dep.startsWith("@belljar/")) {
      runtimeDepViolations.push({
        file: relative(REPO_ROOT, pkgJsonPath),
        line: 1,
        detail: `Non-workspace runtime dependency "${dep}" in packages/${pkgDir}/package.json`,
        repair:
          "Remove external runtime npm dependencies; packages may depend only on @belljar/* workspace packages.",
      });
    }
  }
  const deps = allDepKeys
    .filter((d) => d.startsWith("@belljar/"))
    .map((d) => d.replace(/^@belljar\//, ""))
    .sort();
  const exportsMap = new Map<string, string>();
  for (const [subpath, target] of Object.entries(raw.exports ?? {})) {
    const relTarget = typeof target === "string" ? target : target.default;
    if (typeof relTarget === "string") {
      exportsMap.set(subpath, resolve(pkgPath, relTarget));
    }
  }
  packagesMeta.set(pkgDir, {
    name: pkgDir,
    deps,
    depSet: new Set(deps),
    exportsMap,
  });

  if (L2_SIBLINGS.has(pkgDir)) {
    const forbidden = deps.filter((d) => L2_SIBLINGS.has(d));
    if (forbidden.length > 0) {
      l2Violations.push({
        file: relative(REPO_ROOT, pkgJsonPath),
        line: 1,
        detail: `Forbidden L2 cross-sibling dependency: ${pkgDir} -> ${forbidden.join(", ")}`,
        repair:
          "Move shared types/helpers to @belljar/contracts (L0) or @belljar/engine/internal (L1) instead of linking L2 siblings.",
      });
    }
  }
}

// Package DAG cycle check
const pkgCycleViolations: string[] = [];
const pkgVisitState = new Map<string, 0 | 1 | 2>();
const dfsPkgCycle = (pkg: string, stack: string[]): void => {
  pkgVisitState.set(pkg, 1);
  for (const dep of packagesMeta.get(pkg)?.deps ?? []) {
    const st = pkgVisitState.get(dep) ?? 0;
    if (st === 1) {
      const idx = stack.indexOf(dep);
      const cycle = [...(idx >= 0 ? stack.slice(idx) : stack), pkg, dep];
      pkgCycleViolations.push(cycle.join(" -> "));
    } else if (st === 0) {
      dfsPkgCycle(dep, [...stack, pkg]);
    }
  }
  pkgVisitState.set(pkg, 2);
};
for (const pkg of packagesMeta.keys()) {
  if ((pkgVisitState.get(pkg) ?? 0) === 0) {
    dfsPkgCycle(pkg, []);
  }
}

const packageFiles: string[] = [];
walkFiles(PACKAGES_DIR, packageFiles);
const rootTestFiles: string[] = [];
walkFiles(TESTS_DIR, rootTestFiles);
const allScannedFiles = [...packageFiles, ...rootTestFiles];

const deepImportViolations: Violation[] = [];
const undeclaredSpecViolations: Violation[] = [];
const misplacedTestViolations: Violation[] = [];
const suppressionViolations: Violation[] = [];
const barrelViolations: Violation[] = [];
const quietCdpViolations: Violation[] = [];
const hygieneViolations: Violation[] = [];
const primitiveOwnerViolations: Violation[] = [];
const srcTexts = new Map<string, string>();
const srcLineCounts = new Map<string, number>();
const srcFileGraph = new Map<string, string[]>();

function resolveRelativeTarget(fromFile: string, specifier: string): string | null {
  const base = resolve(dirname(fromFile), specifier);
  const candidates = [base, `${base}.ts`, join(base, "index.ts")];
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      return candidate;
    }
  }
  return null;
}

function resolveWorkspaceTarget(depPkg: string, subpath: string | undefined): string | null {
  const meta = packagesMeta.get(depPkg);
  if (!meta) return null;
  const key = subpath ? `./${subpath}` : ".";
  const mapped = meta.exportsMap.get(key);
  if (mapped && existsSync(mapped) && statSync(mapped).isFile()) {
    return mapped;
  }
  if (!subpath) {
    const fallback = join(PACKAGES_DIR, depPkg, "src", "index.ts");
    if (existsSync(fallback) && statSync(fallback).isFile()) return fallback;
  }
  return null;
}

for (const file of packageFiles) {
  const relPath = relative(REPO_ROOT, file);
  const parts = relPath.split("/");
  const pkgName = parts[1] ?? "";
  const section = parts[2] ?? "";
  const isPkgSrc = section === "src";
  const isPkgTest = section === "test";

  // Check C: No *.test.ts / *.spec.ts inside packages/*/src/
  if (isPkgSrc && TEST_FILE_RE.test(relPath)) {
    misplacedTestViolations.push({
      file: relPath,
      line: 1,
      detail: `Test file inside production src/: ${relPath}`,
      repair: `Move unit tests into packages/${pkgName}/test/ or cross-package integration tests into tests/integration/.`,
    });
  }

  const rawText = readFileSync(file, "utf8");
  const masks = scanSourceMasks(rawText);

  // Extract all import/export specifiers from comment-stripped source
  const fileEdges: string[] = [];
  SPECIFIER_RE.lastIndex = 0;
  for (;;) {
    const match = SPECIFIER_RE.exec(masks.codeWithoutComments);
    if (!match) break;
    const spec = match[1] ?? "";
    const line = lineNumberAt(rawText, match.index);

    // Existing deep-import ban across packages/
    if (CROSS_PKG_REL_SRC_RE.test(spec) || TESTS_DEEP_SRC_RE.test(spec)) {
      deepImportViolations.push({
        file: relPath,
        line,
        detail: `Cross-package /src/ deep import "${spec}"`,
        repair: "Import through a declared @belljar/<pkg> entrypoint instead of reaching into /src/.",
      });
    }

    // Check A: Declared-dependency specifier enforcement in packages/<pkg>/{src,test}
    const wsMatch = WORKSPACE_SPEC_RE.exec(spec);
    if (wsMatch) {
      const depPkg = wsMatch[1] ?? "";
      const subpath = wsMatch[2];
      const pkgMeta = packagesMeta.get(pkgName);
      if ((isPkgSrc || isPkgTest) && pkgMeta && depPkg !== pkgName && !pkgMeta.depSet.has(depPkg)) {
        const repair = isPkgTest
          ? `Move cross-package test to tests/integration/ (importing @belljar/* entrypoints) or split same-package unit tests into packages/${pkgName}/test/${pkgName}-unit.test.ts.`
          : `Declare "@belljar/${depPkg}": "workspace:*" in packages/${pkgName}/package.json (if permitted by the DAG) or depend on @belljar/contracts.`;
        undeclaredSpecViolations.push({
          file: relPath,
          line,
          detail: `Undeclared workspace import "${spec}" in packages/${pkgName}/${section}`,
          repair,
        });
      }

      if (isPkgSrc && file.endsWith(".ts") && !TEST_FILE_RE.test(relPath)) {
        const resolvedWs = resolveWorkspaceTarget(depPkg, subpath);
        if (resolvedWs?.endsWith(".ts")) {
          fileEdges.push(resolvedWs);
        }
      }
    } else if (isPkgSrc && file.endsWith(".ts") && !TEST_FILE_RE.test(relPath) && spec.startsWith(".")) {
      const resolvedRel = resolveRelativeTarget(file, spec);
      if (resolvedRel?.endsWith(".ts")) {
        fileEdges.push(resolvedRel);
      }
    }
  }

  if (isPkgSrc && file.endsWith(".ts") && !TEST_FILE_RE.test(relPath)) {
    srcFileGraph.set(file, [...new Set(fileEdges)].sort());
  }

  // Check D: Type/lint suppression bans in packages/*/src/**
  if (isPkgSrc) {
    COMMENT_BAN_RE.lastIndex = 0;
    for (;;) {
      const match = COMMENT_BAN_RE.exec(masks.commentsOnly);
      if (!match) break;
      const token = match[0];
      const line = lineNumberAt(rawText, match.index);
      suppressionViolations.push({
        file: relPath,
        line,
        detail: `Forbidden lint/type suppression "${token}"`,
        repair: "Fix the underlying type or lint issue directly instead of suppressing the checker.",
      });
    }

    ANY_BAN_RE.lastIndex = 0;
    for (;;) {
      const match = ANY_BAN_RE.exec(masks.codeOnly);
      if (!match) break;
      const token = match[0].trim();
      const line = lineNumberAt(rawText, match.index);
      suppressionViolations.push({
        file: relPath,
        line,
        detail: `Forbidden explicit any ("${token}")`,
        repair: "Use unknown with narrowing, generics, or an explicit interface instead of any.",
      });
    }

    if (!PROCESS_EXIT_ALLOWLIST.has(relPath)) {
      PROCESS_EXIT_RE.lastIndex = 0;
      for (;;) {
        const match = PROCESS_EXIT_RE.exec(masks.codeOnly);
        if (!match) break;
        const line = lineNumberAt(rawText, match.index);
        suppressionViolations.push({
          file: relPath,
          line,
          detail: "Forbidden process.exit() outside entrypoint allowlist",
          repair:
            "Throw an Error or return an exit code to the CLI/daemon/router entrypoint instead of calling process.exit() inside library code.",
        });
      }
    }

    // Check E: Curated barrels (no `export *` or mock/benchmark helpers in packages/*/src/index.ts)
    if (parts.length === 4 && parts[3] === "index.ts") {
      EXPORT_STAR_RE.lastIndex = 0;
      for (;;) {
        const match = EXPORT_STAR_RE.exec(masks.codeOnly);
        if (!match) break;
        const line = lineNumberAt(rawText, match.index);
        barrelViolations.push({
          file: relPath,
          line,
          detail: 'Forbidden wildcard re-export ("export *") in package barrel',
          repair: `Replace wildcard re-exports with explicit named exports in packages/${pkgName}/src/index.ts.`,
        });
      }
      BARREL_TEST_SYMBOL_RE.lastIndex = 0;
      for (;;) {
        const match = BARREL_TEST_SYMBOL_RE.exec(masks.codeOnly);
        if (!match) break;
        const line = lineNumberAt(rawText, match.index);
        barrelViolations.push({
          file: relPath,
          line,
          detail: `Forbidden test/benchmark symbol "${match[1]}" exported from public barrel`,
          repair: "Move test/mock/benchmark exports to an explicit ./testing or ./internal subpath export.",
        });
      }
    }

    // Check F: Quiet CDP (`Runtime.enable` outside explicit allowlist)
    if (!RUNTIME_ENABLE_ALLOWLIST.has(relPath)) {
      RUNTIME_ENABLE_RE.lastIndex = 0;
      for (;;) {
        const match = RUNTIME_ENABLE_RE.exec(masks.codeWithoutComments);
        if (!match) break;
        const line = lineNumberAt(rawText, match.index);
        quietCdpViolations.push({
          file: relPath,
          line,
          detail: 'Forbidden "Runtime.enable" literal outside quiet-CDP allowlist',
          repair:
            "Use Page.createIsolatedWorld for DOM work; raw Runtime.enable is restricted to the explicit CDP policy/gateway/torture allowlist.",
        });
      }
    }

    // Checks H/K/L inputs: production src/*.ts text for the AST and exact ratchets
    if (file.endsWith(".ts") && !TEST_FILE_RE.test(relPath)) {
      srcTexts.set(relPath, rawText);
      srcLineCounts.set(relPath, countLines(rawText));
    }

    // Check I: Single-owner CDP primitives (screencast, human input) via AST call arguments
    primitiveOwnerViolations.push(...findPrimitiveOwnerViolations(relPath, rawText));
  }
}

// Check H: exact file-size ratchet; Check K: exact function-body ratchet; Check L: silent-catch ratchet
const fileSizeViolations = checkFileSizeRatchet(srcLineCounts, FILE_SIZE_RATCHET);
const functionSizeViolations = checkFunctionRatchet(srcTexts, FUNCTION_RATCHET);
const silentCatchViolations = checkEmptyCatchRatchet(srcTexts, EMPTY_CATCH_RATCHET);

// Check J: transitive CLI startup import isolation (static value imports reachable from cli.ts)
const cliSrcTexts = new Map([...srcTexts].filter(([rel]) => rel.startsWith("packages/cli/src/")));
const cliStartupViolations = checkCliStartupImports(CLI_ENTRY, cliSrcTexts);

// Check M: generated operation catalog conformance + I26 client/bypass/runner boundaries
const { catalogViolations, clientBoundaryViolations, bypassViolations, runnerViolations } =
  checkCatalogAndEdgeBoundaries(REPO_ROOT, srcTexts);

// Check A (root tests/): Ban packages/*/src/ deep imports from tests/
for (const file of rootTestFiles) {
  const relPath = relative(REPO_ROOT, file);
  const rawText = readFileSync(file, "utf8");
  const masks = scanSourceMasks(rawText);
  SPECIFIER_RE.lastIndex = 0;
  for (;;) {
    const match = SPECIFIER_RE.exec(masks.codeWithoutComments);
    if (!match) break;
    const spec = match[1] ?? "";
    if (TESTS_DEEP_SRC_RE.test(spec)) {
      deepImportViolations.push({
        file: relPath,
        line: lineNumberAt(rawText, match.index),
        detail: `Forbidden deep import "${spec}" from tests/`,
        repair:
          "Import via public @belljar/* package entrypoints in tests/integration/, or move internal unit tests into packages/<pkg>/test/.",
      });
    }
  }
}

// Check B: File-level import-cycle (knot) ratchet (0 cycles) across packages/*/src/**
const fileCycleViolations: string[] = [];
const fileVisitState = new Map<string, 0 | 1 | 2>();
const dfsFileCycle = (file: string, stack: string[]): void => {
  fileVisitState.set(file, 1);
  for (const dep of srcFileGraph.get(file) ?? []) {
    const st = fileVisitState.get(dep) ?? 0;
    if (st === 1) {
      const idx = stack.indexOf(dep);
      const cycle = [...(idx >= 0 ? stack.slice(idx) : stack), file, dep].map((f) => relative(REPO_ROOT, f));
      fileCycleViolations.push(cycle.join(" -> "));
    } else if (st === 0) {
      dfsFileCycle(dep, [...stack, file]);
    }
  }
  fileVisitState.set(file, 2);
};
for (const file of [...srcFileGraph.keys()].sort()) {
  if ((fileVisitState.get(file) ?? 0) === 0) {
    dfsFileCycle(file, []);
  }
}

// Check G: tracked files contain no hardcoded local home-directory paths
function walkAllRepoFiles(dir: string, out: string[]): void {
  for (const entry of readdirSync(dir)) {
    if (entry === ".git" || entry === "node_modules" || entry === "dist") continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      walkAllRepoFiles(full, out);
    } else if (st.isFile()) {
      const rel = relative(REPO_ROOT, full);
      if (rel !== SELF_REL_PATH) out.push(rel);
    }
  }
}

function listTrackedFiles(): string[] {
  if (existsSync(join(REPO_ROOT, ".git"))) {
    const out = execFileSync("git", ["ls-files", "-z"], { cwd: REPO_ROOT });
    return out
      .toString("utf8")
      .split("\0")
      .filter((entry) => entry.length > 0 && entry !== SELF_REL_PATH)
      .sort();
  }
  const fallback: string[] = [];
  walkAllRepoFiles(REPO_ROOT, fallback);
  return fallback.sort();
}

const trackedFiles = listTrackedFiles();
for (const relPath of trackedFiles) {
  const fullPath = join(REPO_ROOT, relPath);
  if (!existsSync(fullPath) || !statSync(fullPath).isFile()) continue;
  const buf = readFileSync(fullPath);
  if (buf.includes(0)) continue;
  const text = buf.toString("utf8");
  for (const { label, re } of FORBIDDEN_HYGIENE_PATTERNS) {
    re.lastIndex = 0;
    for (;;) {
      const match = re.exec(text);
      if (!match) break;
      hygieneViolations.push({
        file: relPath,
        line: lineNumberAt(text, match.index),
        detail: `Forbidden ${label} ("${match[0]}") in tracked file`,
        repair: "Replace the home-directory path with a repo-relative path or an environment variable.",
      });
    }
  }
}

function reportSection(title: string, items: readonly Violation[]): void {
  if (items.length === 0) return;
  console.error(`\n[${title}] (${items.length} violation${items.length === 1 ? "" : "s"}):`);
  for (const item of items) {
    console.error(`  ${item.file}:${item.line}: ${item.detail}`);
    console.error(`    Repair: ${item.repair}`);
  }
}

const totalViolations =
  runtimeDepViolations.length +
  bunOnlyViolations.length +
  deepImportViolations.length +
  undeclaredSpecViolations.length +
  l2Violations.length +
  pkgCycleViolations.length +
  fileCycleViolations.length +
  misplacedTestViolations.length +
  suppressionViolations.length +
  barrelViolations.length +
  quietCdpViolations.length +
  hygieneViolations.length +
  fileSizeViolations.length +
  functionSizeViolations.length +
  silentCatchViolations.length +
  primitiveOwnerViolations.length +
  cliStartupViolations.length +
  catalogViolations.length +
  clientBoundaryViolations.length +
  bypassViolations.length +
  runnerViolations.length;

if (totalViolations > 0) {
  reportSection("Zero Runtime npm Dependencies", runtimeDepViolations);
  reportSection("Bun-Only Workspace", bunOnlyViolations);
  reportSection("Deep Imports", deepImportViolations);
  reportSection("Undeclared Workspace Specifiers", undeclaredSpecViolations);
  reportSection("L2 Cross-Sibling Dependencies", l2Violations);
  if (pkgCycleViolations.length > 0) {
    console.error(`\n[Package Dependency Cycles] (${pkgCycleViolations.length}):`);
    for (const cycle of pkgCycleViolations) {
      console.error(`  ${cycle}`);
      console.error(
        "    Repair: Break the package cycle by extracting shared interfaces into @belljar/contracts.",
      );
    }
  }
  if (fileCycleViolations.length > 0) {
    console.error(`\n[File-Level Import Cycles] (${fileCycleViolations.length}):`);
    for (const cycle of fileCycleViolations) {
      console.error(`  ${cycle}`);
      console.error(
        "    Repair: Break the file import cycle by extracting shared types/helpers into a lower-layer leaf module.",
      );
    }
  }
  reportSection("Misplaced Tests In src/", misplacedTestViolations);
  reportSection("Type/Lint Suppression Bans In src/", suppressionViolations);
  reportSection("Curated Package Barrels (No export *)", barrelViolations);
  reportSection("Quiet CDP (Runtime.enable Allowlist)", quietCdpViolations);
  reportSection("Tracked Hygiene (No Local User Paths)", hygieneViolations);
  reportSection("Exact File-Size Ratchet (scripts/file-size-ratchet.json)", fileSizeViolations);
  reportSection("Exact Function-Size Ratchet (scripts/function-ratchet.json)", functionSizeViolations);
  reportSection("Silent Catch Ratchet (scripts/empty-catch-ratchet.json)", silentCatchViolations);
  reportSection("Single-Owner CDP Primitives (Screencast / Human Input)", primitiveOwnerViolations);
  reportSection("Transitive CLI Startup Import Isolation", cliStartupViolations);
  reportSection("Generated Operation Catalog Conformance (I01)", catalogViolations);
  reportSection("Client-to-Engine Import Boundary (I26)", clientBoundaryViolations);
  reportSection("Catalog Route Bypass / Local-Only Shortcut Ban (I01/I26)", bypassViolations);
  reportSection("Independent Runner Isolation (I26)", runnerViolations);
  process.exit(1);
}

console.log(
  `check:boundaries OK (${allScannedFiles.length} code files + ${trackedFiles.length} tracked files scanned, ` +
    `${packagesMeta.size} packages, 0 runtime npm deps, 0 non-Bun lockfiles, ` +
    `${deepImportViolations.length} deep imports, ${undeclaredSpecViolations.length} undeclared specifiers, ` +
    `${l2Violations.length} L2-sibling edges, ${pkgCycleViolations.length} package cycles, ` +
    `${fileCycleViolations.length} file cycles, ${misplacedTestViolations.length} misplaced tests, ` +
    `${suppressionViolations.length} type/lint suppression violations, ${barrelViolations.length} barrel violations, ` +
    `${quietCdpViolations.length} quiet-CDP violations, ${hygieneViolations.length} tracked-hygiene violations, ` +
    `${fileSizeViolations.length} file-size violations, ${functionSizeViolations.length} function-size violations, ` +
    `${silentCatchViolations.length} silent-catch violations, ${primitiveOwnerViolations.length} primitive-owner violations, ` +
    `${cliStartupViolations.length} cli-startup violations, ${catalogViolations.length} catalog violations, ` +
    `${clientBoundaryViolations.length} client-boundary violations, ${bypassViolations.length} bypass violations, ` +
    `${runnerViolations.length} runner-isolation violations)`,
);
