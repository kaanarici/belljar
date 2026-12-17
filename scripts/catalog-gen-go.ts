// SPDX-License-Identifier: Apache-2.0
// Go target emitter for the operation catalog generator (slice 03c).
import {
  CATALOG_VERSION_HEADER,
  type CatalogFieldSpec,
  type OperationCatalog,
} from "../packages/contracts/src/catalog.ts";
import { LOCAL_DAEMON_SPEC, renderGoLocalDaemon } from "./catalog-gen-daemon.ts";

function pascalCase(name: string): string {
  return name.replace(/(^|_)(\w)/g, (_, __, ch: string) => ch.toUpperCase());
}

function goBaseType(field: CatalogFieldSpec): string {
  if (field.type === "integer") return "int";
  if (field.type === "boolean") return "bool";
  return "string";
}

function goFieldType(field: CatalogFieldSpec): string {
  const base = goBaseType(field);
  return field.optional ? `*${base}` : base;
}

function renderInputStruct(opName: string, input: Readonly<Record<string, CatalogFieldSpec>>): string[] {
  const structName = `${pascalCase(opName)}CatalogInput`;
  const fields = Object.entries(input);
  if (fields.length === 0) {
    return [`type ${structName} struct{}`, ""];
  }
  const rows = fields.map(([wireName, spec]) => ({
    wireName,
    goName: pascalCase(wireName),
    goType: goFieldType(spec),
    tag: `\`json:"${wireName}${spec.optional ? ",omitempty" : ""}"\``,
  }));
  const maxName = Math.max(...rows.map((r) => r.goName.length));
  const maxType = Math.max(...rows.map((r) => r.goType.length));
  const lines = [`type ${structName} struct {`];
  for (const row of rows) {
    const padName = " ".repeat(maxName - row.goName.length + 1);
    const padType = " ".repeat(maxType - row.goType.length + 1);
    lines.push(`\t${row.goName}${padName}${row.goType}${padType}${row.tag}`);
  }
  lines.push("}", "");
  return lines;
}

function renderGoCatalogTypes(catalog: OperationCatalog): string {
  const opNames = Object.keys(catalog.ops);
  const errorEntries = Object.entries(catalog.errors);
  const maxErrKey = Math.max(...errorEntries.map(([code]) => JSON.stringify(code).length));

  const lines: string[] = [
    "// SPDX-License-Identifier: Apache-2.0",
    "// Code generated from packages/contracts/src/catalog.ts. DO NOT EDIT.",
    "",
    "package belljar",
    "",
    'import "context"',
    "",
    "const (",
    `\tGeneratedCatalogVersion   = ${JSON.stringify(catalog.version)}`,
    `\tGeneratedCatalogMinClient = ${JSON.stringify(catalog.minClient)}`,
    `\tCatalogVersionHeader      = ${JSON.stringify(CATALOG_VERSION_HEADER)}`,
    `\tStateHeader               = ${JSON.stringify(LOCAL_DAEMON_SPEC.stateHeader)}`,
    `\tStateHeaderNone           = ${JSON.stringify(LOCAL_DAEMON_SPEC.stateNone)}`,
    `\tMaxResponseBytes          = ${LOCAL_DAEMON_SPEC.maxResponseBytes}`,
    ")",
    "",
    `var CatalogOpNames = []string{${opNames.map((n) => JSON.stringify(n)).join(", ")}}`,
    "",
    "type CatalogErrorSpec struct {",
    "\tStatus    int",
    "\tRetryable bool",
    "}",
    "",
    "var CatalogErrors = map[string]CatalogErrorSpec{",
    ...errorEntries.map(([code, spec]) => {
      const key = JSON.stringify(code);
      const pad = " ".repeat(maxErrKey - key.length + 1);
      return `\t${key}:${pad}{Status: ${spec.status}, Retryable: ${spec.retryable}},`;
    }),
    "}",
    "",
    "var CatalogOpFields = map[string]map[string]string{",
  ];

  for (const [opName, op] of Object.entries(catalog.ops)) {
    const keys = Object.keys(op.input);
    const maxKey = keys.length > 0 ? Math.max(...keys.map((k) => JSON.stringify(pascalCase(k)).length)) : 0;
    lines.push(`\t${JSON.stringify(opName)}: {`);
    for (const k of keys) {
      const gk = JSON.stringify(pascalCase(k));
      const pad = " ".repeat(maxKey - gk.length + 1);
      lines.push(`\t\t${gk}:${pad}${JSON.stringify(k)},`);
    }
    lines.push("\t},");
  }
  lines.push("}", "");

  for (const [opName, op] of Object.entries(catalog.ops)) {
    lines.push(...renderInputStruct(opName, op.input));
  }

  lines.push(
    "type CatalogTransport interface {",
    "\tTransportKind() string",
    "\tInvoke(ctx context.Context, op string, args map[string]any, clientVersion string) (map[string]any, error)",
    "}",
    "",
  );
  return lines.join("\n");
}

function renderGoCatalogClient(catalog: OperationCatalog, frozenVersion?: string): string {
  const version = frozenVersion ?? catalog.version;
  const isNMinusOne = frozenVersion !== undefined;
  const pkgName = isNMinusOne ? "v1_0" : "belljar";

  const lines: string[] = [
    "// SPDX-License-Identifier: Apache-2.0",
    `// Code generated from packages/contracts/src/catalog.ts (v${version}). DO NOT EDIT.`,
    "",
    `package ${pkgName}`,
    "",
    'import "context"',
    "",
    `const CatalogClientVersion = ${JSON.stringify(version)}`,
    "",
  ];

  if (isNMinusOne) {
    lines.push(
      "type CatalogTransport interface {",
      "\tTransportKind() string",
      "\tInvoke(ctx context.Context, op string, args map[string]any, clientVersion string) (map[string]any, error)",
      "}",
      "",
    );
    for (const [opName, op] of Object.entries(catalog.ops)) {
      lines.push(...renderInputStruct(opName, op.input));
    }
  }

  lines.push(
    "type CatalogClient struct {",
    "\ttransport CatalogTransport",
    "}",
    "",
    "func NewCatalogClient(transport CatalogTransport) *CatalogClient {",
    "\treturn &CatalogClient{transport: transport}",
    "}",
  );

  for (const [opName, op] of Object.entries(catalog.ops)) {
    const methodName = pascalCase(opName);
    const inputName = `${methodName}CatalogInput`;
    const fields = Object.entries(op.input);
    lines.push("");
    lines.push(
      `func (c *CatalogClient) ${methodName}(ctx context.Context, in ${inputName}) (map[string]any, error) {`,
    );
    lines.push("\targs := make(map[string]any)");
    for (const [wireName, field] of fields) {
      const goName = pascalCase(wireName);
      if (field.optional) {
        lines.push(`\tif in.${goName} != nil {`);
        lines.push(`\t\targs[${JSON.stringify(wireName)}] = *in.${goName}`);
        lines.push("\t}");
      } else {
        lines.push(`\targs[${JSON.stringify(wireName)}] = in.${goName}`);
      }
    }
    lines.push(`\treturn c.transport.Invoke(ctx, ${JSON.stringify(opName)}, args, CatalogClientVersion)`);
    lines.push("}");
  }

  lines.push("");
  return lines.join("\n");
}

export function buildGoGeneratedFiles(
  catalog: OperationCatalog,
  frozen: OperationCatalog,
): Record<string, string> {
  return {
    "sdks/go/catalog_types_gen.go": renderGoCatalogTypes(catalog),
    "sdks/go/catalog_client_gen.go": renderGoCatalogClient(catalog),
    "sdks/go/local_daemon_gen.go": renderGoLocalDaemon(),
    "sdks/go/v1_0/catalog_client_gen.go": renderGoCatalogClient(frozen, "1.0"),
  };
}
