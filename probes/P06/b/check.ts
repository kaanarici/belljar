// Alternative B descriptor check (CI): every client, the CLI and the MCP list must match the implementation's descriptors,
// and the 1.0 surface must equal the frozen descriptors.v1.0.json.
import { mkdtempSync, readFileSync, writeFileSync, existsSync, cpSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { COMMANDS } from "./cli.ts";
import * as tsClient from "./client.ts";
import { TOOLS } from "./mcp.ts";
import { descriptors } from "./ops.ts";
import * as tsClient10 from "./v1_0/client.ts";

const here = import.meta.dir;
const cmp = (a: string, b: string) => {
  const [a1, a2] = a.split(".").map(Number) as [number, number];
  const [b1, b2] = b.split(".").map(Number) as [number, number];
  return a1 - b1 || a2 - b2;
};
const at = (v: string) =>
  Object.fromEntries(descriptors().filter((d) => cmp(d.since, v) <= 0).map((d) => [d.name, d.fields.filter((f) => cmp(f.since, v) <= 0).map((f) => f.name).sort()]));
const norm = (t: Record<string, string[]>) => JSON.stringify(Object.fromEntries(Object.entries(t).sort().map(([k, v]) => [k, [...v].sort()])));

const problems: string[] = [];
const expect = (label: string, version: string, table: Record<string, string[]>, methods: string[]) => {
  if (norm(table) !== norm(at(version))) problems.push(`${label} (v${version}) does not match implementation descriptors`);
  if ([...methods].sort().join() !== Object.keys(table).sort().join()) problems.push(`${label} methods ${methods.sort()} differ from its descriptors`);
};
const protoMethods = (c: Function) => Object.getOwnPropertyNames(c.prototype).filter((n) => n !== "constructor");

const frozen = join(here, "descriptors.v1.0.json");
if (process.argv[2] === "--freeze") writeFileSync(frozen, `${JSON.stringify(descriptors().filter((d) => d.since === "1.0").map((d) => ({ ...d, fields: d.fields.filter((f) => f.since === "1.0") })), null, 2)}\n`);
const now = `${JSON.stringify(descriptors().filter((d) => d.since === "1.0").map((d) => ({ ...d, fields: d.fields.filter((f) => f.since === "1.0") })), null, 2)}\n`;
if (!existsSync(frozen) || readFileSync(frozen, "utf8") !== now) problems.push("implementation changed the frozen 1.0 surface");

expect("TS client", tsClient.VERSION, tsClient.DESCRIPTORS, protoMethods(tsClient.Client));
expect("TS client 1.0", tsClient10.VERSION, tsClient10.DESCRIPTORS, protoMethods(tsClient10.Client));
for (const [label, file] of [["Python client", "client.py"], ["Python client 1.0", "v1_0/client.py"]] as const) {
  const r = Bun.spawnSync(["python3", "-I", "-B", "-c", "import json,runpy,sys; m=runpy.run_path(sys.argv[1]); print(json.dumps([m['VERSION'], m['DESCRIPTORS'], [n for n in dir(m['Client']) if not n.startswith('_')]]))", join(here, file)]);
  const [v, table, methods] = JSON.parse(r.stdout.toString());
  expect(label, v, table, methods);
}
const goDir = mkdtempSync(join(tmpdir(), "p06-bcheck-"));
cpSync(join(here, "bj"), join(goDir, "bj"), { recursive: true });
cpSync(join(here, "../shared/rt.go"), join(goDir, "bj/rt.go"));
writeFileSync(join(goDir, "go.mod"), "module p06\n\ngo 1.22\n");
writeFileSync(join(goDir, "main.go"), `package main\nimport ("encoding/json"; "fmt"; "reflect"; "strings"; "p06/bj")\nfunc main() { t := reflect.TypeOf(&bj.Client{}); m := []string{}; for i := 0; i < t.NumMethod(); i++ { n := t.Method(i).Name; m = append(m, strings.ToLower(n[:1])+n[1:]) }; b, _ := json.Marshal([]any{bj.Version, bj.Descriptors, m}); fmt.Println(string(b)) }\n`);
const g = Bun.spawnSync(["go", "run", "."], { cwd: goDir, env: { ...process.env, GOFLAGS: "-mod=mod" } });
if (g.exitCode !== 0) problems.push(`Go client does not build: ${g.stderr.toString().slice(0, 300)}`);
else {
  const [v, table, methods] = JSON.parse(g.stdout.toString());
  expect("Go client", v, table, methods);
}
const cliTable = Object.fromEntries(Object.entries(COMMANDS).map(([k, c]) => [k, Object.keys(c.flags).map((f) => (f === "file" ? "data_b64" : f))]));
expect("CLI", "1.1", cliTable, Object.keys(cliTable));
const mcpWant = descriptors().filter((d) => d.mcp);
if (norm(Object.fromEntries(TOOLS.map((t) => [t.name, Object.keys(t.inputSchema.properties)]))) !== norm(Object.fromEntries(mcpWant.map((d) => [d.name, d.fields.map((f) => f.name)]))))
  problems.push("MCP tool list does not match descriptors marked mcp");
for (const p of problems) console.error(`check: ${p}`);
process.exit(problems.length ? 1 : 0);
