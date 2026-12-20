#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0
// Operation catalog generator (ADR 02, P06 Option A). Flags: (none), --check, --freeze <major.minor>.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  type CatalogFieldSpec,
  compareCatalogVersion,
  OPERATION_CATALOG,
  type OperationCatalog,
} from "../packages/contracts/src/catalog.ts";
import { findUnexpectedGeneratedFiles } from "./catalog-gen-daemon.ts";
import { buildGoGeneratedFiles } from "./catalog-gen-go.ts";
import { buildPythonGeneratedFiles } from "./catalog-gen-python.ts";

const DEFAULT_ROOT = resolve(import.meta.dir, "..");
const FROZEN_V1_0_REL = "packages/contracts/src/catalog.v1.0.json";
const IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

export function projectCatalog(catalog: OperationCatalog, version: string): OperationCatalog {
  const ops: Record<string, OperationCatalog["ops"][string]> = {};
  for (const [name, op] of Object.entries(catalog.ops)) {
    if (compareCatalogVersion(op.since, version) > 0) continue;
    const input: Record<string, CatalogFieldSpec> = {};
    for (const [fieldName, field] of Object.entries(op.input)) {
      if (compareCatalogVersion(field.since ?? op.since, version) <= 0) {
        input[fieldName] = field;
      }
    }
    ops[name] = { ...op, input };
  }
  return { ...catalog, version, ops };
}

function pascalCase(name: string): string {
  return name.replace(/(^|_)(\w)/g, (_, __, ch: string) => ch.toUpperCase());
}

function fieldTsType(field: CatalogFieldSpec): string {
  if (field.enum && field.enum.length > 0) {
    return field.enum.map((v) => JSON.stringify(v)).join(" | ");
  }
  if (field.type === "integer") return "number";
  if (field.type === "boolean") return "boolean";
  return "string";
}

function formatTsLiteral(value: unknown, indent = 0): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  const pad = " ".repeat(indent);
  const next = " ".repeat(indent + 2);
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    const inline = `[${value.map((v) => formatTsLiteral(v, 0)).join(", ")}]`;
    if (value.every((v) => typeof v !== "object" || v === null) && indent + inline.length <= 104) {
      return inline;
    }
    return `[\n${value.map((v) => `${next}${formatTsLiteral(v, indent + 2)},`).join("\n")}\n${pad}]`;
  }
  const entries = Object.entries(value);
  if (entries.length === 0) return "{}";
  const allPrimitive = entries.every(([, v]) => typeof v !== "object" || v === null);
  const inline = `{ ${entries
    .map(([k, v]) => `${IDENT_RE.test(k) ? k : JSON.stringify(k)}: ${formatTsLiteral(v, 0)}`)
    .join(", ")} }`;
  if (allPrimitive && indent + inline.length <= 88) {
    return inline;
  }
  return `{\n${entries
    .map(([k, v]) => {
      const key = IDENT_RE.test(k) ? k : JSON.stringify(k);
      const rendered = formatTsLiteral(v, indent + 2);
      const single = `${next}${key}: ${rendered},`;
      if (typeof v === "string" && single.length > 110) {
        return `${next}${key}:\n${next}  ${rendered},`;
      }
      return single;
    })
    .join("\n")}\n${pad}}`;
}

function renderCatalogTypes(catalog: OperationCatalog): string {
  const opNames = Object.keys(catalog.ops);
  const lines: string[] = [
    "// SPDX-License-Identifier: Apache-2.0",
    "// GENERATED from packages/contracts/src/catalog.ts. Do not edit.",
    'import type { SnapshotCatalogResult, WatchCatalogResult } from "../catalog.ts";',
    "",
    `export const GENERATED_CATALOG_VERSION = ${JSON.stringify(catalog.version)} as const;`,
    `export const GENERATED_CATALOG_MIN_CLIENT = ${JSON.stringify(catalog.minClient)} as const;`,
    "",
    `export type CatalogOpName = ${opNames.map((n) => JSON.stringify(n)).join(" | ")};`,
    "",
    `export const CATALOG_OP_NAMES: readonly CatalogOpName[] = [${opNames.map((n) => JSON.stringify(n)).join(", ")}];`,
    "",
    "export function isCatalogOpName(value: string): value is CatalogOpName {",
    `  return ${opNames.map((n) => `value === ${JSON.stringify(n)}`).join(" || ")};`,
    "}",
    "",
  ];

  for (const [name, op] of Object.entries(catalog.ops)) {
    lines.push(`export interface ${pascalCase(name)}CatalogInput {`);
    for (const [fieldName, field] of Object.entries(op.input)) {
      lines.push(`  ${fieldName}${field.optional ? "?" : ""}: ${fieldTsType(field)};`);
    }
    lines.push("}", "");
  }

  lines.push("export interface CatalogInputMap {");
  for (const name of opNames) {
    lines.push(`  ${name}: ${pascalCase(name)}CatalogInput;`);
  }
  lines.push("}", "");

  lines.push("export interface CatalogOutputMap {");
  for (const [name, op] of Object.entries(catalog.ops)) {
    lines.push(`  ${name}: ${op.outputType};`);
  }
  lines.push("}", "");

  lines.push("export type CatalogHandlers<TCtx> = {");
  for (const name of opNames) {
    lines.push(
      `  ${name}: (ctx: TCtx, args: CatalogInputMap[${JSON.stringify(name)}]) => Promise<CatalogOutputMap[${JSON.stringify(name)}]>;`,
    );
  }
  lines.push("};", "");

  lines.push("export interface CatalogTransport {");
  lines.push('  readonly transportKind: "local" | "remote";');
  lines.push("  invoke<K extends CatalogOpName>(");
  lines.push("    op: K,");
  lines.push("    args: CatalogInputMap[K],");
  lines.push("    options?: { clientVersion?: string },");
  lines.push("  ): Promise<CatalogOutputMap[K]>;");
  lines.push("}", "");

  return lines.join("\n");
}

function renderCatalogValidators(catalog: OperationCatalog): string {
  const lines: string[] = [
    "// SPDX-License-Identifier: Apache-2.0",
    "// GENERATED from packages/contracts/src/catalog.ts. Do not edit.",
    "import {",
    "  type CatalogErrorCode,",
    "  type CatalogFieldSpec,",
    "  compareCatalogVersion,",
    "  negotiateCatalogVersion,",
    "  OPERATION_CATALOG,",
    '} from "../catalog.ts";',
    'import type { CatalogInputMap, CatalogOpName } from "./catalog-types.ts";',
    "",
    "export type CatalogValidationResult<T> =",
    "  | { readonly ok: true; readonly value: T; readonly version: string }",
    "  | { readonly ok: false; readonly code: CatalogErrorCode; readonly reason: string };",
    "",
    "function isPlainRecord(value: unknown): value is Record<string, unknown> {",
    '  return typeof value === "object" && value !== null && !Array.isArray(value);',
    "}",
    "",
    "function validateField(op: string, name: string, spec: CatalogFieldSpec, raw: unknown): string | null {",
    '  if (spec.type === "string") {',
    `    if (typeof raw !== "string") return \`\${op}.\${name}_must_be_string\`;`,
    "    if (spec.maxLength !== undefined && raw.length > spec.maxLength) {",
    `      return \`\${op}.\${name}_exceeds_max_length\`;`,
    "    }",
    `    if (spec.enum && !spec.enum.includes(raw)) return \`\${op}.\${name}_invalid_enum\`;`,
    "    return null;",
    "  }",
    '  if (spec.type === "boolean") {',
    `    return typeof raw === "boolean" ? null : \`\${op}.\${name}_must_be_boolean\`;`,
    "  }",
    `  if (typeof raw !== "number" || !Number.isSafeInteger(raw)) return \`\${op}.\${name}_must_be_integer\`;`,
    `  if (spec.min !== undefined && raw < spec.min) return \`\${op}.\${name}_below_min\`;`,
    `  if (spec.max !== undefined && raw > spec.max) return \`\${op}.\${name}_above_max\`;`,
    "  return null;",
    "}",
    "",
    "export function validateCatalogOpInput<K extends CatalogOpName>(",
    "  op: K,",
    "  raw: unknown,",
    `  clientVersion: string = ${JSON.stringify(catalog.version)},`,
    "): CatalogValidationResult<CatalogInputMap[K]> {",
    "  const ver = negotiateCatalogVersion(clientVersion, OPERATION_CATALOG.minClient, OPERATION_CATALOG.version);",
    "  if (!ver.ok) return { ok: false, code: ver.code, reason: ver.reason };",
    "  const opSpec = OPERATION_CATALOG.ops[op];",
    "  if (!opSpec || compareCatalogVersion(opSpec.since, ver.version) > 0) {",
    `    return { ok: false, code: "unknown_op", reason: \`op_\${op}_unavailable_in_\${ver.version}\` };`,
    "  }",
    "  if (!isPlainRecord(raw)) {",
    `    return { ok: false, code: "invalid_argument", reason: \`\${op}_args_must_be_object\` };`,
    "  }",
    "  const fields = opSpec.input as Readonly<Record<string, CatalogFieldSpec>>;",
    "  const cleaned: Record<string, unknown> = {};",
    "  for (const [key, val] of Object.entries(raw)) {",
    "    if (val === undefined) continue;",
    "    const spec = fields[key];",
    "    if (!spec || compareCatalogVersion(spec.since ?? opSpec.since, ver.version) > 0) {",
    `      return { ok: false, code: "invalid_argument", reason: \`unknown_field:\${op}.\${key}\` };`,
    "    }",
    "    const err = validateField(op, key, spec, val);",
    '    if (err) return { ok: false, code: "invalid_argument", reason: err };',
    "    cleaned[key] = val;",
    "  }",
    "  for (const [key, spec] of Object.entries(fields)) {",
    "    if (compareCatalogVersion(spec.since ?? opSpec.since, ver.version) > 0) continue;",
    "    if (!spec.optional && cleaned[key] === undefined) {",
    `      return { ok: false, code: "invalid_argument", reason: \`missing_field:\${op}.\${key}\` };`,
    "    }",
    "  }",
    "  return { ok: true, value: cleaned as CatalogInputMap[K], version: ver.version };",
    "}",
    "",
  ];
  return lines.join("\n");
}

function renderCatalogMcp(catalog: OperationCatalog): string {
  const tools = Object.entries(catalog.ops)
    .filter(([, op]) => op.mcp)
    .map(([opName, op]) => {
      const properties: Record<string, Record<string, unknown>> = {
        sessionId: { type: "string", description: "Session id from browser_open" },
      };
      const required: string[] = ["sessionId"];
      for (const [fieldName, field] of Object.entries(op.input)) {
        if (field.mcp === false) continue;
        const prop: Record<string, unknown> = { type: field.type, description: field.description };
        if (field.enum) prop.enum = [...field.enum];
        if (field.min !== undefined) prop.minimum = field.min;
        if (field.max !== undefined) prop.maximum = field.max;
        properties[fieldName] = prop;
        if (!field.optional) required.push(fieldName);
      }
      return {
        op: opName,
        name: op.mcpName ?? `browser_${opName}`,
        title: op.mcpTitle ?? pascalCase(opName),
        description: op.mcpDescription ?? opName,
        readOnlyHint: op.effect === "read",
        inputSchema: {
          type: "object",
          properties,
          required,
          additionalProperties: false,
        },
      };
    });

  const lines: string[] = [
    "// SPDX-License-Identifier: Apache-2.0",
    "// GENERATED from packages/contracts/src/catalog.ts. Do not edit.",
    'import type { CatalogOpName } from "./catalog-types.ts";',
    "",
    "export interface CatalogMcpPropertySchema {",
    '  readonly type: "string" | "integer" | "boolean";',
    "  readonly description: string;",
    "  readonly enum?: readonly string[];",
    "  readonly minimum?: number;",
    "  readonly maximum?: number;",
    "}",
    "",
    "export interface CatalogMcpToolSpec {",
    "  readonly op: CatalogOpName;",
    "  readonly name: string;",
    "  readonly title: string;",
    "  readonly description: string;",
    "  readonly readOnlyHint: boolean;",
    "  readonly inputSchema: {",
    '    readonly type: "object";',
    "    readonly properties: Readonly<Record<string, CatalogMcpPropertySchema>>;",
    "    readonly required: readonly string[];",
    "    readonly additionalProperties: false;",
    "  };",
    "}",
    "",
    `export const CATALOG_MCP_TOOLS: readonly CatalogMcpToolSpec[] = ${formatTsLiteral(tools, 0)};`,
    "",
  ];
  return lines.join("\n");
}

function renderCatalogCli(catalog: OperationCatalog): string {
  const cliOps: Record<
    string,
    {
      op: string;
      flags: Record<
        string,
        { field: string; type: "string" | "integer" | "boolean"; cliType: "string" | "boolean" }
      >;
    }
  > = {};
  for (const [opName, op] of Object.entries(catalog.ops)) {
    if (!op.cli) continue;
    const flags: Record<
      string,
      { field: string; type: "string" | "integer" | "boolean"; cliType: "string" | "boolean" }
    > = {};
    for (const [fieldName, field] of Object.entries(op.input)) {
      if (!field.cli) continue;
      flags[field.cli] = {
        field: fieldName,
        type: field.type,
        cliType: field.type === "boolean" ? "boolean" : "string",
      };
    }
    cliOps[opName] = { op: opName, flags };
  }

  const lines: string[] = [
    "// SPDX-License-Identifier: Apache-2.0",
    "// GENERATED from packages/contracts/src/catalog.ts. Do not edit.",
    'import type { CatalogInputMap, CatalogOpName } from "./catalog-types.ts";',
    'import { validateCatalogOpInput } from "./catalog-validators.ts";',
    "",
    "export interface CatalogCliFlagSpec {",
    "  readonly field: string;",
    '  readonly type: "string" | "integer" | "boolean";',
    '  readonly cliType: "string" | "boolean";',
    "}",
    "",
    "export interface CatalogCliOpSpec {",
    "  readonly op: CatalogOpName;",
    "  readonly flags: Readonly<Record<string, CatalogCliFlagSpec>>;",
    "}",
    "",
    `export const CATALOG_CLI_SPECS: Readonly<Record<CatalogOpName, CatalogCliOpSpec>> = ${formatTsLiteral(cliOps, 0)};`,
    "",
    "export function catalogCliOptionMap(",
    "  op: CatalogOpName,",
    '): Record<string, { readonly type: "string" | "boolean" }> {',
    '  const out: Record<string, { readonly type: "string" | "boolean" }> = {};',
    "  for (const [flag, spec] of Object.entries(CATALOG_CLI_SPECS[op].flags)) {",
    "    out[flag] = { type: spec.cliType };",
    "  }",
    "  return out;",
    "}",
    "",
    "export function parseCatalogCliInput<K extends CatalogOpName>(",
    "  op: K,",
    "  values: Readonly<Record<string, unknown>>,",
    "):",
    "  | { readonly ok: true; readonly value: CatalogInputMap[K] }",
    "  | { readonly ok: false; readonly reason: string } {",
    "  const raw: Record<string, unknown> = {};",
    "  for (const [flag, spec] of Object.entries(CATALOG_CLI_SPECS[op].flags)) {",
    "    const val = values[flag];",
    "    if (val === undefined) continue;",
    '    if (spec.type === "boolean") {',
    "      if (val === true) raw[spec.field] = true;",
    '    } else if (spec.type === "integer") {',
    '      if (typeof val !== "string" || !/^-?\\d+$/.test(val.trim())) {',
    `        return { ok: false, reason: \`invalid_flag:--\${flag}_must_be_integer\` };`,
    "      }",
    "      raw[spec.field] = Number.parseInt(val.trim(), 10);",
    "    } else {",
    '      if (typeof val !== "string") {',
    `        return { ok: false, reason: \`invalid_flag:--\${flag}_must_be_string\` };`,
    "      }",
    "      const trimmed = val.trim();",
    "      if (trimmed.length > 0) raw[spec.field] = trimmed;",
    "    }",
    "  }",
    "  const validated = validateCatalogOpInput(op, raw);",
    "  if (!validated.ok) return { ok: false, reason: validated.reason };",
    "  return { ok: true, value: validated.value };",
    "}",
    "",
  ];
  return lines.join("\n");
}

function renderSdkClient(catalog: OperationCatalog, frozenVersion?: string): string {
  const version = frozenVersion ?? catalog.version;
  const opNames = Object.keys(catalog.ops);
  const imports = [
    "CatalogTransport",
    ...opNames.map((n) => `${pascalCase(n)}CatalogInput`),
    ...Object.values(catalog.ops).map((o) => o.outputType),
  ];
  const uniqueSortedImports = [...new Set(imports)].sort((a, b) => a.localeCompare(b));
  const isNMinusOne = frozenVersion !== undefined;

  const lines: string[] = [
    "// SPDX-License-Identifier: Apache-2.0",
    `// GENERATED from packages/contracts/src/catalog.ts (v${version}). Do not edit.`,
    "import type {",
    ...uniqueSortedImports.map((t) => `  ${t},`),
    '} from "@belljar/contracts";',
    "",
    `export const CATALOG_CLIENT_VERSION = ${JSON.stringify(version)} as const;`,
    "",
  ];

  if (isNMinusOne) {
    for (const [name, op] of Object.entries(catalog.ops)) {
      lines.push(`export interface ${pascalCase(name)}V10Input {`);
      for (const [fieldName, field] of Object.entries(op.input)) {
        lines.push(`  ${fieldName}${field.optional ? "?" : ""}: ${fieldTsType(field)};`);
      }
      lines.push("}", "");
    }
  }

  lines.push(`export class ${isNMinusOne ? "CatalogClientV10" : "CatalogClient"} {`);
  lines.push("  constructor(private readonly transport: CatalogTransport) {}");
  for (const [name, op] of Object.entries(catalog.ops)) {
    const inType = isNMinusOne ? `${pascalCase(name)}V10Input` : `${pascalCase(name)}CatalogInput`;
    lines.push("");
    lines.push(`  ${name}(args: ${inType} = {}): Promise<${op.outputType}> {`);
    lines.push(
      `    return this.transport.invoke(${JSON.stringify(name)}, args as ${pascalCase(name)}CatalogInput, {`,
    );
    lines.push("      clientVersion: CATALOG_CLIENT_VERSION,");
    lines.push("    });");
    lines.push("  }");
  }
  lines.push("}", "");
  return lines.join("\n");
}

export function buildGeneratedFiles(repoRoot = DEFAULT_ROOT): Record<string, string> {
  const frozenPath = join(repoRoot, FROZEN_V1_0_REL);
  const frozen = existsSync(frozenPath)
    ? (JSON.parse(readFileSync(frozenPath, "utf8")) as OperationCatalog)
    : projectCatalog(OPERATION_CATALOG, "1.0");
  return {
    "packages/contracts/src/generated/catalog-types.ts": renderCatalogTypes(OPERATION_CATALOG),
    "packages/contracts/src/generated/catalog-validators.ts": renderCatalogValidators(OPERATION_CATALOG),
    "packages/contracts/src/generated/catalog-mcp.ts": renderCatalogMcp(OPERATION_CATALOG),
    "packages/contracts/src/generated/catalog-cli.ts": renderCatalogCli(OPERATION_CATALOG),
    "packages/sdk/src/generated/catalog-client.ts": renderSdkClient(OPERATION_CATALOG),
    "packages/sdk/src/generated/v1_0/catalog-client.ts": renderSdkClient(frozen, "1.0"),
    ...buildPythonGeneratedFiles(OPERATION_CATALOG, frozen),
    ...buildGoGeneratedFiles(OPERATION_CATALOG, frozen),
  };
}

export function checkCatalogConformance(repoRoot = DEFAULT_ROOT): string[] {
  const problems: string[] = [];
  const frozenPath = join(repoRoot, FROZEN_V1_0_REL);
  if (!existsSync(frozenPath)) {
    problems.push(`Missing frozen catalog snapshot: ${FROZEN_V1_0_REL}`);
    return problems;
  }
  const frozenObj = JSON.parse(readFileSync(frozenPath, "utf8")) as OperationCatalog;
  const projected = projectCatalog(OPERATION_CATALOG, "1.0");
  if (JSON.stringify(projected) !== JSON.stringify(frozenObj)) {
    problems.push(
      `Catalog changed the frozen 1.0 surface in ${FROZEN_V1_0_REL} (breaking change without a major version bump)`,
    );
  }
  const generated = buildGeneratedFiles(repoRoot);
  for (const [rel, expected] of Object.entries(generated)) {
    const abs = join(repoRoot, rel);
    if (!existsSync(abs) || readFileSync(abs, "utf8") !== expected) {
      problems.push(`Stale or hand-edited generated catalog file: ${rel}`);
    }
  }
  problems.push(...findUnexpectedGeneratedFiles(repoRoot, generated));
  return problems;
}

if (import.meta.main) {
  const mode = process.argv[2];
  if (mode === "--freeze") {
    const ver = process.argv[3];
    if (!ver) {
      console.error("Usage: bun scripts/catalog-gen.ts --freeze <major.minor>");
      process.exit(1);
    }
    const target = join(DEFAULT_ROOT, `packages/contracts/src/catalog.v${ver}.json`);
    if (existsSync(target)) {
      console.error(`Refusing to overwrite frozen catalog ${target}`);
      process.exit(1);
    }
    writeFileSync(target, `${JSON.stringify(projectCatalog(OPERATION_CATALOG, ver), null, 2)}\n`, "utf8");
    console.log(`Froze ${target}`);
    process.exit(0);
  }
  if (mode === "--check") {
    const problems = checkCatalogConformance(DEFAULT_ROOT);
    if (problems.length > 0) {
      for (const p of problems) console.error(`catalog-gen --check: ${p}`);
      process.exit(1);
    }
    console.log("catalog-gen --check: PASS");
    process.exit(0);
  }
  for (const [rel, content] of Object.entries(buildGeneratedFiles(DEFAULT_ROOT))) {
    const abs = join(DEFAULT_ROOT, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, "utf8");
  }
  console.log("Generated catalog outputs.");
}
