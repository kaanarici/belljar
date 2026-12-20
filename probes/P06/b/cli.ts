// Alternative B: handwritten CLI. COMMANDS is checked by check.ts. Exit 2 on any error.
import { readFileSync } from "node:fs";
import { BjError, http } from "../shared/rt.ts";

export const COMMANDS: Record<string, { flags: Record<string, "string" | "integer" | "file">; stream?: true }> = {
  create: { flags: { url: "string" } },
  snapshot: { flags: { session: "string" } },
  act: { flags: { session: "string", ref: "string", action: "string" } },
  upload: { flags: { session: "string", ref: "string", name: "string", file: "file" } },
  handoff: { flags: { session: "string", to: "string", reason: "string" } },
  watch: { flags: { session: "string", after: "integer", limit: "integer", wait_ms: "integer" }, stream: true },
  close: { flags: { session: "string" } },
};

if (import.meta.main) {
  const [cmd, ...rest] = process.argv.slice(2);
  try {
    const spec = COMMANDS[cmd ?? ""];
    if (!spec) throw new BjError("unknown_op", `unknown command ${cmd}`, false);
    const args: Record<string, unknown> = {};
    for (let i = 0; i < rest.length; i += 2) {
      const flag = rest[i]!.replace(/^--/, "");
      const kind = spec.flags[flag];
      if (!kind) throw new BjError("invalid_argument", `unknown flag --${flag}`, false);
      const raw = rest[i + 1]!;
      if (kind === "file") args.data_b64 = readFileSync(raw).toString("base64");
      else args[flag] = kind === "integer" ? Number(raw) : raw;
    }
    const t = http(process.env.BJ_URL!, process.env.BJ_TOKEN!, process.env.BJ_VERSION ?? "1.1");
    console.log(JSON.stringify(await t(cmd!, args, !!spec.stream)));
  } catch (e) {
    const err = e instanceof BjError ? e : new BjError("internal", String(e), true);
    console.error(JSON.stringify({ error: { code: err.code, message: err.message, retryable: err.retryable } }));
    process.exit(2);
  }
}
