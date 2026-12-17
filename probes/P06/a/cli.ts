// Alternative A: one generic CLI interpreted from the catalog. `bj <op> --field value`; exit 2 on any error.
import { readFileSync } from "node:fs";
import { BjError, http } from "../shared/rt.ts";
import { catalog, type OpDef } from "./catalog.ts";

const [opName, ...rest] = process.argv.slice(2);
const op = (catalog.ops as Record<string, OpDef>)[opName ?? ""];
try {
  if (!op) throw new BjError("unknown_op", `unknown command ${opName}`, false);
  const args: Record<string, unknown> = {};
  for (let i = 0; i < rest.length; i += 2) {
    const name = rest[i]!.replace(/^--/, "");
    const f = op.input[name];
    if (!f) throw new BjError("invalid_argument", `unknown flag --${name}`, false);
    const raw = rest[i + 1]!;
    args[name] = f.cli === "file" ? readFileSync(raw).toString("base64") : f.type === "integer" ? Number(raw) : raw;
  }
  const t = http(process.env.BJ_URL!, process.env.BJ_TOKEN!, process.env.BJ_VERSION ?? catalog.version);
  console.log(JSON.stringify(await t(opName!, args, !!op.stream)));
} catch (e) {
  const err = e instanceof BjError ? e : new BjError("internal", String(e), true);
  console.error(JSON.stringify({ error: { code: err.code, message: err.message, retryable: err.retryable } }));
  process.exit(2);
}
