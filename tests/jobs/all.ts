// SPDX-License-Identifier: Apache-2.0
// Every customer job in one queue (one Chrome suite, CONC lanes, slowest first).
import { runJobs } from "./lib.ts";

const files = (process.env.JOBS ?? "sdk-local remote http fleet cli mcp other-sdks")
  .split(/\s+/)
  .filter(Boolean);
for (const f of files) await import(`./${f}.ts`);
await runJobs(Number(process.env.CONC ?? 7));
