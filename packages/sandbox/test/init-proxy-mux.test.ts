// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

interface HarnessOutput {
  ok: boolean;
  proxyPid: number;
  dials: number;
  inProgressDials: number;
  baselineFds: number;
  finalFds: number;
}

describe("guest egress proxy single-process poll() multiplexer", () => {
  test("compiles and passes concurrent echo, half-close drain, slow-reader backpressure, and >128 slot reuse without FD leaks", () => {
    const guestDir = resolve(import.meta.dir, "../guest");
    const harnessSrc = resolve(import.meta.dir, "proxy-mux-harness.c");
    const workDir = mkdtempSync(join(tmpdir(), "belljar-proxy-mux-"));

    try {
      const binPath = join(workDir, "proxy-mux-harness");
      execFileSync("cc", ["-O2", "-Wall", "-Wextra", "-Werror", `-I${guestDir}`, harnessSrc, "-o", binPath], {
        stdio: "pipe",
      });

      const raw = execFileSync(binPath, [], {
        encoding: "utf8",
        timeout: 30_000,
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();

      const parsed = JSON.parse(raw) as HarnessOutput;
      expect(parsed.ok).toBe(true);
      expect(parsed.proxyPid).toBeGreaterThan(0);
      expect(parsed.dials).toBeGreaterThanOrEqual(250);
      expect(parsed.inProgressDials).toBeGreaterThan(0);
      expect(parsed.finalFds).toBeLessThanOrEqual(parsed.baselineFds);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  }, 30_000);

  test("init.c wires single-process init-proxy.h multiplexer and 64 KiB steady-state CDP relay buffer", () => {
    const proxyHeader = readFileSync(resolve(import.meta.dir, "../guest/init-proxy.h"), "utf8");
    const initSrc = readFileSync(resolve(import.meta.dir, "../guest/init.c"), "utf8");

    const proxyCode = proxyHeader.replace(/\/\*[\s\S]*?\*\//g, "");
    expect(proxyCode).toContain("#define BELLJAR_PROXY_MAX_CONNS 512");
    expect(proxyCode).toContain("#define BELLJAR_PROXY_BUF_SIZE 16384");
    expect(proxyCode).toContain("poll(pfds, nfds, -1)");
    expect(proxyCode).toContain("SO_ERROR");
    expect(proxyCode).toContain("SHUT_WR");
    expect(proxyCode).not.toContain("fork(");
    expect(proxyCode).not.toContain("30000");

    expect(initSrc).toContain('#include "init-proxy.h"');
    expect(initSrc).toContain("belljar_run_egress_proxy_loop");
    expect(initSrc).toContain("static char cbuf[65536];");
    expect(initSrc).not.toContain("char cbuf[8192];");

    const proxyFnStart = initSrc.indexOf("start_loopback_egress_proxy");
    const proxyFnEnd = initSrc.indexOf("probe_chrome_cdp_ready");
    expect(proxyFnStart).toBeGreaterThan(0);
    expect(proxyFnEnd).toBeGreaterThan(proxyFnStart);
    const proxyFn = initSrc.slice(proxyFnStart, proxyFnEnd);
    const forkMatches = proxyFn.match(/\bfork\s*\(/g) ?? [];
    expect(forkMatches).toHaveLength(1);
  });
});
