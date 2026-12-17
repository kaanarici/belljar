// SPDX-License-Identifier: Apache-2.0
// Listener prober for bench/restart: a fresh connection to /v1/health every 20 ms, in its own process so the
// harness's Playwright traffic cannot starve it. Writes one summary line to <out> on SIGTERM.
//   bun bench/restart/probe.ts <origin> <out>
import { writeFileSync } from "node:fs";

const [origin = "", out = ""] = process.argv.slice(2);
const stats = { n: 0, refused: 0, maxMs: 0, slowOver250: 0 };
let running = true;
process.on("SIGTERM", () => {
  running = false;
});
while (running) {
  const t0 = performance.now();
  try {
    const res = await fetch(`${origin}/v1/health`, { keepalive: false, headers: { connection: "close" } });
    await res.arrayBuffer();
    if (res.status >= 500 && res.status !== 503) stats.refused += 1;
  } catch {
    stats.refused += 1;
  }
  const ms = performance.now() - t0;
  stats.n += 1;
  if (ms > 250) stats.slowOver250 += 1;
  stats.maxMs = Math.max(stats.maxMs, Number(ms.toFixed(1)));
  await Bun.sleep(20);
}
writeFileSync(out, JSON.stringify(stats));
process.exit(0);
