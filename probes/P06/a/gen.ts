// Generator for alternative A. `bun a/gen.ts` writes gen/; `--check` fails on stale output or a changed frozen surface;
// `--freeze 1.0` writes catalog.v1.0.json once at release.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { catalog, type Catalog, type FieldSpec } from "./catalog.ts";

const here = import.meta.dir;
const cmp = (a: string, b: string) => {
  const [a1, a2] = a.split(".").map(Number) as [number, number];
  const [b1, b2] = b.split(".").map(Number) as [number, number];
  return a1 - b1 || a2 - b2;
};

export function project(c: Catalog, v: string): Catalog {
  const ops: Catalog["ops"] = {};
  for (const [name, op] of Object.entries(c.ops)) {
    if (cmp(op.since, v) > 0) continue;
    const input = Object.fromEntries(Object.entries(op.input).filter(([, f]) => cmp(f.since ?? op.since, v) <= 0));
    ops[name] = { ...op, input };
  }
  return { ...c, version: v, ops };
}

const pascal = (s: string) => s.replace(/(^|_)(\w)/g, (_, __, ch: string) => ch.toUpperCase());
const tsType = (t: string, f?: FieldSpec) =>
  f?.enum ? f.enum.map((e) => JSON.stringify(e)).join(" | ") : ({ string: "string", integer: "number", array: "unknown[]", object: "Record<string, unknown>", boolean: "boolean" } as Record<string, string>)[t];

function types(c: Catalog): string {
  let s = `// GENERATED from catalog.ts. Do not edit.\nimport type { Ctx } from "../../shared/server.ts";\n`;
  for (const [name, op] of Object.entries(c.ops)) {
    s += `export type ${pascal(name)}Input = { ${Object.entries(op.input).map(([k, f]) => `${k}${f.optional ? "?" : ""}: ${tsType(f.type, f)}`).join("; ")} };\n`;
    s += `export type ${pascal(name)}Output = { ${Object.entries(op.output).map(([k, t]) => `${k}: ${tsType(t)}`).join("; ")} };\n`;
  }
  s += `export type Handlers = {\n${Object.entries(c.ops)
    .map(([n, op]) => `  ${n}: (ctx: Ctx & { args: ${pascal(n)}Input }) => ${op.stream ? `AsyncIterable<${pascal(n)}Output>` : `Promise<${pascal(n)}Output>`};`)
    .join("\n")}\n};\n`;
  return s;
}

function tsClient(c: Catalog, shared: string): string {
  let s = `// GENERATED from catalog.ts (v${c.version}). Do not edit.\nimport type { Transport } from "${shared}/rt.ts";\n`;
  s += `import type * as T from "./types.ts";\nexport const VERSION = "${c.version}";\nexport class Client {\n  constructor(private t: Transport) {}\n`;
  for (const [n, op] of Object.entries(c.ops)) {
    const out = op.stream ? `T.${pascal(n)}Output[]` : `T.${pascal(n)}Output`;
    s += `  ${n}(args: T.${pascal(n)}Input): Promise<${out}> {\n    return this.t("${n}", args, ${!!op.stream});\n  }\n`;
  }
  return `${s}}\n`;
}

function pyClient(c: Catalog): string {
  let s = `# GENERATED from catalog.ts (v${c.version}). Do not edit.\nVERSION = "${c.version}"\n\n\nclass Client:\n    def __init__(self, rt):\n        self.rt = rt\n`;
  for (const [n, op] of Object.entries(c.ops)) {
    const params = Object.entries(op.input).map(([k, f]) => (f.optional ? `${k}=None` : k));
    s += `\n    def ${n}(self, *, ${params.join(", ")}):\n        return self.rt.call("${n}", {${Object.keys(op.input).map((k) => `"${k}": ${k}`).join(", ")}}, ${op.stream ? "True" : "False"})\n`;
  }
  return s;
}

function goClient(c: Catalog): string {
  let s = `// GENERATED from catalog.ts (v${c.version}). Do not edit.\npackage bj\n\nconst Version = "${c.version}"\n\ntype Client struct{ Rt *Rt }\n`;
  for (const [n, op] of Object.entries(c.ops)) {
    s += `\ntype ${pascal(n)}Input struct {\n${Object.entries(op.input)
      .map(([k, f]) => `\t${pascal(k)} ${f.optional ? "*" : ""}${f.type === "integer" ? "int" : "string"} \`json:"${k}${f.optional ? ",omitempty" : ""}"\``)
      .join("\n")}\n}\n`;
    s += op.stream
      ? `\nfunc (c *Client) ${pascal(n)}(in ${pascal(n)}Input) ([]map[string]any, error) {\n\tout, err := c.Rt.Call("${n}", in, true)\n\tif err != nil {\n\t\treturn nil, err\n\t}\n\treturn out.([]map[string]any), nil\n}\n`
      : `\nfunc (c *Client) ${pascal(n)}(in ${pascal(n)}Input) (map[string]any, error) {\n\tout, err := c.Rt.Call("${n}", in, false)\n\tif err != nil {\n\t\treturn nil, err\n\t}\n\treturn out.(map[string]any), nil\n}\n`;
  }
  return s;
}

function mcpTools(c: Catalog): string {
  const tools = Object.entries(c.ops)
    .filter(([, op]) => op.mcp)
    .map(([n, op]) => ({
      name: n,
      stream: !!op.stream,
      inputSchema: {
        type: "object",
        properties: Object.fromEntries(Object.entries(op.input).map(([k, f]) => [k, { type: f.type, ...(f.enum ? { enum: f.enum } : {}) }])),
        required: Object.entries(op.input).filter(([, f]) => !f.optional).map(([k]) => k),
        additionalProperties: false,
      },
    }));
  return `${JSON.stringify(tools, null, 2)}\n`;
}

export function outputs(): Record<string, string> {
  const frozen = JSON.parse(readFileSync(join(here, "catalog.v1.0.json"), "utf8")) as Catalog;
  return {
    "gen/types.ts": types(catalog),
    "gen/client.ts": tsClient(catalog, "../../shared"),
    "gen/client.py": pyClient(catalog),
    "gen/bj/client.go": goClient(catalog),
    "gen/mcp.json": mcpTools(catalog),
    "gen/v1_0/types.ts": types(frozen).replaceAll("../../shared", "../../../shared"),
    "gen/v1_0/client.ts": tsClient(frozen, "../../../shared"),
    "gen/v1_0/client.py": pyClient(frozen),
  };
}

if (import.meta.main) {
  const arg = process.argv[2];
  if (arg === "--freeze") {
    const p = join(here, `catalog.v${process.argv[3]}.json`);
    if (existsSync(p)) throw new Error(`${p} already frozen`);
    writeFileSync(p, `${JSON.stringify(project(catalog, process.argv[3]!), null, 2)}\n`);
    process.exit(0);
  }
  const problems: string[] = [];
  const frozen = readFileSync(join(here, "catalog.v1.0.json"), "utf8");
  if (`${JSON.stringify(project(catalog, "1.0"), null, 2)}\n` !== frozen) problems.push("catalog changed the frozen 1.0 surface (breaking change without a major bump)");
  for (const [rel, text] of Object.entries(outputs())) {
    const p = join(here, rel);
    if (arg === "--check") {
      if (!existsSync(p) || readFileSync(p, "utf8") !== text) problems.push(`stale generated file ${rel}`);
    } else {
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, text);
    }
  }
  for (const p of problems) console.error(`gen --check: ${p}`);
  process.exit(problems.length ? 1 : 0);
}
