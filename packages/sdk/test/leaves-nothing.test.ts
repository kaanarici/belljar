// SPDX-License-Identifier: Apache-2.0
// A server opens sessions for months, so what one leaves in the temporary folder adds up.
import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

const program = `
  const { createBrowser } = await import(${JSON.stringify(join(import.meta.dir, "../src/index.ts"))});
  const browser = createBrowser({ warmPoolSize: 0 });
  const session = await browser.open({ allow: [], quietDenyAllWarning: true });
  await session.goto("about:blank").catch(() => {});
  await session.close();
  await browser.close();
  process.exit(0);
`;

test("a closed session leaves nothing in the temporary folder", async () => {
  // Short, as on a server: Chrome keeps a socket below it.
  const temp = mkdtempSync("/tmp/bj-");
  try {
    const child = Bun.spawn([process.execPath, "-e", program], {
      env: { ...process.env, TMPDIR: temp, BELLJAR_RUNTIME_DIR: join(temp, "run") },
      stderr: "pipe",
    });
    expect(await child.exited, await new Response(child.stderr).text()).toBe(0);
    expect(readdirSync(temp).filter((name) => name !== "run")).toEqual([]);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}, 60_000);
