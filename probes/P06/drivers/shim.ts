// TS client shim: stdin {token, op, args} lines -> stdout {ok} | {err}. Calls go through the client's typed methods.
import { resolve } from "node:path";
import { BjError, http, local, type Transport } from "../shared/rt.ts";
import { inproc } from "../shared/server.ts";

const [clientPath, mode] = process.argv.slice(2) as [string, string];
const mod = await import(resolve(clientPath));
let make: (token: string) => Transport;
let close = () => {};
if (mode.startsWith("inproc:")) {
  const { contract } = await import(resolve(mode.slice(7)));
  const s = inproc({ contract, keysPath: process.env.BJ_KEYS!, auditPath: process.env.BJ_AUDIT! });
  make = (token) => local(s.invoke, token, mod.VERSION, contract.errors);
  close = s.close;
} else make = (token) => http(mode, token, mod.VERSION);

for await (const line of console) {
  const { token, op, args } = JSON.parse(line);
  const client = new mod.Client(make(token));
  try {
    if (typeof client[op] !== "function") throw new BjError("unknown_op", `client has no ${op}`, false);
    console.log(JSON.stringify({ ok: await client[op](args) }));
  } catch (e: any) {
    console.log(JSON.stringify({ err: { code: e.code ?? "internal", retryable: e.retryable ?? null, message: String(e.message) } }));
  }
}
close();
process.exit(0);
