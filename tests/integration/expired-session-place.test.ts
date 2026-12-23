// SPDX-License-Identifier: Apache-2.0
// A session that runs out of time makes room for the next one, also when each session has its own helper process.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createBrowser } from "@belljar/sdk";

const apiKey = "belljar_sk_expired_place_0123456789";
const cli = join(import.meta.dir, "../../packages/cli/src/cli.ts");
// Short, because helpers put unix sockets under it.
const root = mkdtempSync("/tmp/bj-expired-");
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe.each(["with", "without"])("%s session helpers", (mode) => {
  test("the only place is free again once its session has timed out, and the session says how it ended", async () => {
    const dir = mkdtempSync(join(root, "d-"));
    const owners = join(dir, "o");
    const args = [
      "--port",
      "0",
      "--max-concurrent",
      "1",
      ...(mode === "with" ? ["--owner-dir", owners] : []),
    ];
    const daemon = Bun.spawn([process.execPath, cli, "daemon", ...args], {
      env: { ...process.env, BELLJAR_DAEMON_API_KEY: apiKey, BELLJAR_HOME: join(dir, "h"), TMPDIR: dir },
      stdout: "pipe",
      stderr: "ignore",
    });
    try {
      let out = "";
      for await (const chunk of daemon.stdout) {
        out += new TextDecoder().decode(chunk);
        if (out.includes("\n")) break;
      }
      const { url } = JSON.parse(out) as { url: string };
      const browser = createBrowser({ endpoint: url, apiKey });
      const timed = await browser.open({ allow: [], ttlMs: 4_000 });
      const { leaseId, deadlineMs } = timed.lease;
      await expect(browser.open({ allow: [], ttlMs: 4_000 })).rejects.toThrow("capacity");
      await Bun.sleep(deadlineMs - Date.now());

      let next: Awaited<ReturnType<typeof browser.open>> | undefined;
      while (!next && Date.now() < deadlineMs + 10_000) {
        next = await browser.open({ allow: [] }).catch(() => undefined);
        if (!next) await Bun.sleep(100);
      }
      expect(next).toBeDefined();
      const ended = await fetch(`${url}/v1/leases/${leaseId}`, {
        headers: { authorization: `Bearer ${apiKey}` },
      });
      expect(await ended.json()).toMatchObject({
        state: "reaped",
        retirement: { reason: "deadline_expired" },
      });
      await next?.close();
      // Its helper leaves too, not only its place.
      const helpers = () =>
        mode === "with" ? readdirSync(owners).filter((name) => name.endsWith(".json")) : [];
      for (let i = 0; i < 100 && helpers().length > 0; i++) await Bun.sleep(100);
      expect(helpers()).toEqual([]);
    } finally {
      daemon.kill("SIGTERM");
      await daemon.exited;
    }
  }, 60_000);
});
