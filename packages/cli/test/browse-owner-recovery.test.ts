// SPDX-License-Identifier: Apache-2.0
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import type net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CLI = join(import.meta.dir, "../src/cli.ts");
let srv: http.Server;
let origin = "";
let hits = 0;

beforeAll(async () => {
  srv = http.createServer((req, res) => {
    if (req.url === "/") hits += 1;
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(
      '<!doctype html><html><body><p id="state">INITIAL</p><button id="mutate" onclick="document.getElementById(\'state\').textContent=\'MUTATED_AFTER_CLICK\'">Mutate</button></body></html>',
    );
  });
  srv.listen(0, "127.0.0.1");
  await once(srv, "listening");
  origin = `http://127.0.0.1:${(srv.address() as net.AddressInfo).port}`;
});

afterAll(() => {
  srv?.close();
});

async function runCli(
  env: Record<string, string>,
  args: readonly string[],
  timeoutMs = 15_000,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const child = Bun.spawn([process.execPath, CLI, ...args], {
    env,
    stdout: "pipe",
    stderr: "pipe",
    timeout: timeoutMs,
    killSignal: "SIGKILL",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { exitCode, stdout, stderr };
}

describe("CLI browse split-owner front crash recovery", () => {
  test("browse snapshot transparently starts a replacement front daemon after front SIGKILL", async () => {
    hits = 0;
    const scratch = mkdtempSync(join(tmpdir(), "bj-cli-owner-rec-"));
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "",
      HOME: scratch,
      TMPDIR: `${scratch}/`,
      BELLJAR_HOME: join(scratch, "bj"),
      BELLJAR_SESSION_OWNERS: "1",
      NO_PROXY: "127.0.0.1,localhost",
    };

    try {
      const opened = await runCli(env, ["browse", "open", `${origin}/`, "--allow", origin, "--json"]);
      expect(opened.exitCode).toBe(0);
      expect(hits).toBe(1);

      const clicked = await runCli(env, ["browse", "click", "#mutate", "--json"]);
      expect(clicked.exitCode).toBe(0);

      const statusBefore = await runCli(env, ["daemon", "status", "--json"]);
      expect(statusBefore.exitCode).toBe(0);
      const beforePid = (JSON.parse(statusBefore.stdout) as { pid?: number }).pid;
      expect(typeof beforePid).toBe("number");
      if (!beforePid) return;

      // Kill ONLY the front daemon process; the detached owner holds Chrome and the listener fd.
      process.kill(beforePid, "SIGKILL");
      for (let i = 0; i < 40; i++) {
        try {
          process.kill(beforePid, 0);
          await Bun.sleep(25);
        } catch {
          break;
        }
      }

      // Direct browse snapshot must auto-start a replacement front (not hang on the orphaned listener backlog).
      const snapRes = await runCli(env, ["browse", "snapshot", "--reset-diff", "--json"], 10_000);
      expect(snapRes.exitCode).toBe(0);
      const snapJson = JSON.parse(snapRes.stdout) as { ok?: boolean; snapshot?: { tree?: string } };
      expect(snapJson.ok).toBe(true);
      expect(snapJson.snapshot?.tree).toContain("MUTATED_AFTER_CLICK");
      expect(hits).toBe(1);

      const statusAfter = await runCli(env, ["daemon", "status", "--json"]);
      expect(statusAfter.exitCode).toBe(0);
      const afterPid = (JSON.parse(statusAfter.stdout) as { pid?: number }).pid;
      expect(typeof afterPid).toBe("number");
      expect(afterPid).not.toBe(beforePid);
    } finally {
      await runCli(env, ["browse", "close", "--json"], 10_000).catch(() => {});
      await runCli(env, ["daemon", "stop", "--json"], 10_000).catch(() => {});
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 30_000);
});
