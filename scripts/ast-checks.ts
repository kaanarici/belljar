// SPDX-License-Identifier: Apache-2.0
import { dirname, join, normalize } from "node:path";
import * as ts from "typescript";

export interface Violation {
  file: string;
  line: number;
  detail: string;
  repair: string;
}

/** One measured item (file, function, catch count) keyed for an exact ratchet. */
export interface Measurement {
  file: string;
  line: number;
  value: number;
}

export interface RatchetSpec {
  /** Repo-relative ratchet JSON path, quoted in repair hints. */
  ratchetPath: string;
  /** Items at or below the floor need no override; overrides at or below it are obsolete. */
  floor: number;
  unit: string;
  growRepair: string;
}

export interface FileSizeRatchet {
  maxNewFileLines: number;
  overrides: Record<string, number>;
}

export interface FunctionRatchet {
  maxFunctionLines: number;
  overrides: Record<string, number>;
}

export interface EmptyCatchRatchet {
  counts: Record<string, number>;
}

export const FILE_SIZE_RATCHET_PATH = "scripts/file-size-ratchet.json";
export const FUNCTION_RATCHET_PATH = "scripts/function-ratchet.json";
export const EMPTY_CATCH_RATCHET_PATH = "scripts/empty-catch-ratchet.json";

export const SINGLE_OWNER_PRIMITIVES: ReadonlyArray<{
  label: string;
  methods: ReadonlySet<string>;
  owners: ReadonlySet<string>;
  repair: string;
}> = [
  {
    label: "screencast",
    methods: new Set(["Page.startScreencast", "Page.stopScreencast", "Page.screencastFrameAck"]),
    owners: new Set(["packages/engine/src/screencast-hub.ts"]),
    repair: "Subscribe to the session's shared ScreencastHub instead of driving the screencast directly.",
  },
  {
    label: "human input",
    methods: new Set(["Input.dispatchMouseEvent", "Input.dispatchKeyEvent"]),
    owners: new Set([
      "packages/engine/src/human-input.ts",
      "packages/runtime/src/executor/ops.ts",
      "packages/runtime/src/executor/humanize.ts",
    ]),
    repair:
      "Dispatch input through @belljar/engine human-input (handoff) or the runtime executor ops/humanize owners.",
  },
];

export const CLI_LAZY_PACKAGES: ReadonlySet<string> = new Set(["daemon", "fleet", "evals", "oracle"]);

export function countLines(text: string): number {
  return text.length === 0 ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
}

export function parseSource(relPath: string, text: string): ts.SourceFile {
  return ts.createSourceFile(relPath, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
}

function lineOf(sf: ts.SourceFile, pos: number): number {
  return sf.getLineAndCharacterOfPosition(pos).line + 1;
}

function walk(node: ts.Node, visit: (n: ts.Node) => void): void {
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
}

/**
 * Exact ratchet: every measured item above the floor needs a ceiling equal to its value,
 * and every ceiling must name a live item that is still above the floor.
 */
export function checkExactRatchet(
  spec: RatchetSpec,
  measured: ReadonlyMap<string, Measurement>,
  ceilings: Readonly<Record<string, number>>,
): Violation[] {
  const out: Violation[] = [];
  for (const [key, m] of measured) {
    const ceiling = ceilings[key] ?? spec.floor;
    if (m.value > ceiling) {
      out.push({
        file: m.file,
        line: m.line,
        detail: `${key} has ${m.value} ${spec.unit} (ratchet ceiling: ${ceiling})`,
        repair: spec.growRepair,
      });
    }
  }
  for (const [key, ceiling] of Object.entries(ceilings)) {
    const m = measured.get(key);
    if (ceiling <= spec.floor) {
      out.push({
        file: spec.ratchetPath,
        line: 1,
        detail: `Obsolete override "${key}": ${ceiling} <= floor ${spec.floor}`,
        repair: `Delete "${key}" from ${spec.ratchetPath}; the default ceiling already covers it.`,
      });
    } else if (!m) {
      out.push({
        file: spec.ratchetPath,
        line: 1,
        detail: `Override "${key}" no longer matches anything on disk`,
        repair: `Delete "${key}" from ${spec.ratchetPath} (or rename it to the item's new key).`,
      });
    } else if (m.value < ceiling) {
      const fix =
        m.value <= spec.floor
          ? `delete "${key}" (now ${m.value} <= ${spec.floor})`
          : `set "${key}" to ${m.value}`;
      out.push({
        file: spec.ratchetPath,
        line: 1,
        detail: `Stale ceiling "${key}": ${ceiling} > actual ${m.value} ${spec.unit}`,
        repair: `Tighten the ratchet: in ${spec.ratchetPath}, ${fix}.`,
      });
    }
  }
  return out;
}

export function checkFileSizeRatchet(
  lineCounts: ReadonlyMap<string, number>,
  ratchet: FileSizeRatchet,
): Violation[] {
  const measured = new Map<string, Measurement>();
  for (const [file, value] of lineCounts) measured.set(file, { file, line: 1, value });
  return checkExactRatchet(
    {
      ratchetPath: FILE_SIZE_RATCHET_PATH,
      floor: ratchet.maxNewFileLines,
      unit: "lines",
      growRepair: `Split cohesive responsibilities into smaller modules (<= ${ratchet.maxNewFileLines} lines) instead of growing oversized files.`,
    },
    measured,
    ratchet.overrides,
  );
}

// --- Function-body line-count ratchet ---------------------------------------------------------

type FunctionLike =
  | ts.FunctionDeclaration
  | ts.MethodDeclaration
  | ts.FunctionExpression
  | ts.ArrowFunction
  | ts.ConstructorDeclaration;

function isFunctionLike(node: ts.Node): node is FunctionLike {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isConstructorDeclaration(node)
  );
}

function propertyNameText(name: ts.PropertyName, sf: ts.SourceFile): string {
  return ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isPrivateIdentifier(name)
    ? name.text
    : name.getText(sf);
}

function functionName(node: FunctionLike, sf: ts.SourceFile): string {
  if (ts.isConstructorDeclaration(node)) return "constructor";
  if (node.name) return propertyNameText(node.name, sf);
  const parent = node.parent;
  if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) return parent.name.text;
  if ((ts.isPropertyAssignment(parent) || ts.isPropertyDeclaration(parent)) && parent.initializer === node) {
    return propertyNameText(parent.name, sf);
  }
  if (ts.isBinaryExpression(parent) && parent.right === node) return parent.left.getText(sf);
  if ((ts.isCallExpression(parent) || ts.isNewExpression(parent)) && parent.expression !== node) {
    return `<${parent.expression.getText(sf)} callback>`;
  }
  return "<anonymous>";
}

function enclosingChain(node: ts.Node, sf: ts.SourceFile): string[] {
  const chain: string[] = [];
  for (let p = node.parent; p && !ts.isSourceFile(p); p = p.parent) {
    if ((ts.isClassDeclaration(p) || ts.isClassExpression(p)) && p.name) chain.unshift(p.name.text);
    else if (isFunctionLike(p)) chain.unshift(functionName(p, sf));
  }
  return chain;
}

export interface FunctionSpan {
  key: string;
  line: number;
  lines: number;
}

/** Every function-like node with a stable key `relPath::Enclosing.chain::name` (duplicates get `#n`). */
export function measureFunctions(relPath: string, text: string): FunctionSpan[] {
  const sf = parseSource(relPath, text);
  const spans: FunctionSpan[] = [];
  const seen = new Map<string, number>();
  walk(sf, (node) => {
    if (!isFunctionLike(node)) return;
    const chain = enclosingChain(node, sf);
    const base = [relPath, ...(chain.length > 0 ? [chain.join(".")] : []), functionName(node, sf)].join("::");
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    const startLine = lineOf(sf, node.getStart(sf));
    spans.push({
      key: n === 1 ? base : `${base}#${n}`,
      line: startLine,
      lines: lineOf(sf, node.getEnd()) - startLine + 1,
    });
  });
  return spans;
}

export function checkFunctionRatchet(
  files: ReadonlyMap<string, string>,
  ratchet: FunctionRatchet,
): Violation[] {
  const measured = new Map<string, Measurement>();
  for (const [file, text] of files) {
    for (const span of measureFunctions(file, text)) {
      measured.set(span.key, { file, line: span.line, value: span.lines });
    }
  }
  return checkExactRatchet(
    {
      ratchetPath: FUNCTION_RATCHET_PATH,
      floor: ratchet.maxFunctionLines,
      unit: "lines",
      growRepair: `Extract named helpers so the function body stays <= ${ratchet.maxFunctionLines} lines.`,
    },
    measured,
    ratchet.overrides,
  );
}

// --- Silent error swallowing ------------------------------------------------------------------

function isSilentCallback(node: ts.Node | undefined): boolean {
  if (!node || !(ts.isArrowFunction(node) || ts.isFunctionExpression(node))) return false;
  const body = node.body;
  if (ts.isBlock(body)) return body.statements.length === 0;
  const expr = ts.isParenthesizedExpression(body) ? body.expression : body;
  return (
    (ts.isIdentifier(expr) && expr.text === "undefined") ||
    expr.kind === ts.SyntaxKind.NullKeyword ||
    (ts.isVoidExpression(expr) && ts.isLiteralExpression(expr.expression))
  );
}

/** Lines of empty `catch {}` blocks and `.catch(() => {} | undefined | null)` callbacks. */
export function findSilentCatches(relPath: string, text: string): Array<{ line: number; kind: string }> {
  const sf = parseSource(relPath, text);
  const hits: Array<{ line: number; kind: string }> = [];
  walk(sf, (node) => {
    if (ts.isCatchClause(node) && node.block.statements.length === 0) {
      hits.push({ line: lineOf(sf, node.getStart(sf)), kind: "empty catch {}" });
    } else if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "catch" &&
      isSilentCallback(node.arguments[0])
    ) {
      hits.push({ line: lineOf(sf, node.expression.name.getStart(sf)), kind: "silent .catch(() => {})" });
    }
  });
  return hits;
}

export function checkEmptyCatchRatchet(
  files: ReadonlyMap<string, string>,
  ratchet: EmptyCatchRatchet,
): Violation[] {
  const measured = new Map<string, Measurement>();
  for (const [file, text] of files) {
    const hits = findSilentCatches(file, text);
    measured.set(file, { file, line: hits.at(-1)?.line ?? 1, value: hits.length });
  }
  return checkExactRatchet(
    {
      ratchetPath: EMPTY_CATCH_RATCHET_PATH,
      floor: 0,
      unit: "silent catches",
      growRepair:
        "Handle, log, or rethrow the error (or narrow the catch to the expected failure) instead of swallowing it silently.",
    },
    measured,
    ratchet.counts,
  );
}

// --- Single-owner CDP primitives --------------------------------------------------------------

/** Flags call expressions whose argument is (or is a file-level const bound to) an owned CDP method. */
export function findPrimitiveOwnerViolations(relPath: string, text: string): Violation[] {
  const primitives = SINGLE_OWNER_PRIMITIVES.filter((p) => !p.owners.has(relPath));
  if (primitives.length === 0) return [];
  const sf = parseSource(relPath, text);
  const constStrings = new Map<string, string>();
  for (const stmt of sf.statements) {
    if (!ts.isVariableStatement(stmt) || !(stmt.declarationList.flags & ts.NodeFlags.Const)) continue;
    for (const decl of stmt.declarationList.declarations) {
      if (ts.isIdentifier(decl.name) && decl.initializer && ts.isStringLiteralLike(decl.initializer)) {
        constStrings.set(decl.name.text, decl.initializer.text);
      }
    }
  }
  const out: Violation[] = [];
  walk(sf, (node) => {
    if (!ts.isCallExpression(node)) return;
    for (const arg of node.arguments) {
      const method = ts.isStringLiteralLike(arg)
        ? arg.text
        : ts.isIdentifier(arg)
          ? constStrings.get(arg.text)
          : undefined;
      if (method === undefined) continue;
      for (const p of primitives) {
        if (!p.methods.has(method)) continue;
        out.push({
          file: relPath,
          line: lineOf(sf, arg.getStart(sf)),
          detail: `Forbidden "${method}" call outside ${p.label} owner(s): ${[...p.owners].join(", ")}`,
          repair: p.repair,
        });
      }
    }
  });
  return out;
}

// --- Transitive CLI startup import isolation ----------------------------------------------------

/** Specifiers that load a module at startup: non-type static imports and re-exports. */
export function staticValueImports(relPath: string, text: string): Array<{ spec: string; line: number }> {
  const sf = parseSource(relPath, text);
  const out: Array<{ spec: string; line: number }> = [];
  for (const stmt of sf.statements) {
    let spec: ts.Expression | undefined;
    if (ts.isImportDeclaration(stmt) && !stmt.importClause?.isTypeOnly) spec = stmt.moduleSpecifier;
    else if (ts.isExportDeclaration(stmt) && !stmt.isTypeOnly) spec = stmt.moduleSpecifier;
    if (spec && ts.isStringLiteral(spec)) out.push({ spec: spec.text, line: lineOf(sf, stmt.getStart(sf)) });
  }
  return out;
}

function resolveRelative(fromRel: string, spec: string, files: ReadonlyMap<string, string>): string | null {
  const base = normalize(join(dirname(fromRel), spec));
  for (const candidate of [base, `${base}.ts`, join(base, "index.ts")]) {
    if (files.has(candidate)) return candidate;
  }
  return null;
}

/**
 * BFS over static value-import edges from `entry` through relative imports inside `files`; any
 * reachable `@belljar/<lazy>` import is a violation reported with its import chain.
 */
export function checkCliStartupImports(entry: string, files: ReadonlyMap<string, string>): Violation[] {
  const out: Violation[] = [];
  const parent = new Map<string, string | null>([[entry, null]]);
  const queue = [entry];
  const chainTo = (file: string): string[] => {
    const chain: string[] = [];
    for (let f: string | null | undefined = file; f; f = parent.get(f)) chain.unshift(f);
    return chain;
  };
  while (queue.length > 0) {
    const file = queue.shift() as string;
    const text = files.get(file);
    if (text === undefined) continue;
    for (const { spec, line } of staticValueImports(file, text)) {
      const ws = /^@belljar\/([^/]+)/.exec(spec);
      if (ws && CLI_LAZY_PACKAGES.has(ws[1] ?? "")) {
        out.push({
          file,
          line,
          detail: `CLI cold start statically loads "${spec}" via ${[...chainTo(file), spec].join(" -> ")}`,
          repair: `Load "${spec}" lazily via await import("${spec}") inside the subcommand handler, or use import type.`,
        });
        continue;
      }
      const target = spec.startsWith(".") ? resolveRelative(file, spec, files) : null;
      if (target && !parent.has(target)) {
        parent.set(target, file);
        queue.push(target);
      }
    }
  }
  return out;
}
