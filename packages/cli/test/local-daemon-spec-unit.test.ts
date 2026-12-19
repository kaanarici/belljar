// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  buildLocalDaemonStartArgs,
  cleanLocalDaemonEnv,
  LOCAL_DAEMON_SPEC,
  resolveLocalDaemonIdleShutdownMs,
  resolveLocalDaemonRuntimeDir,
} from "../src/local-daemon-gen.ts";

describe("unified local daemon launch spec (TS)", () => {
  test("buildLocalDaemonStartArgs honors BELLJAR_SESSION_OWNERS and allowLoopbackEgress identically", () => {
    const rt = "/tmp/belljar-rt";
    const locatorPath = join(rt, LOCAL_DAEMON_SPEC.locatorFile);
    const keyPath = join(rt, LOCAL_DAEMON_SPEC.keyFile);
    const journalPath = join(rt, LOCAL_DAEMON_SPEC.journalFile);

    const offArgs = buildLocalDaemonStartArgs(
      { idleShutdownMs: 60_000, keyPath, locatorPath, journalPath, allowLoopbackEgress: true },
      {},
    );
    expect(offArgs).toContain("--allow-loopback-egress");
    expect(offArgs).not.toContain("--owner-dir");
    expect(offArgs.slice(0, LOCAL_DAEMON_SPEC.daemonStartBaseArgs.length)).toEqual([
      ...LOCAL_DAEMON_SPEC.daemonStartBaseArgs,
    ]);

    const onArgs = buildLocalDaemonStartArgs(
      { idleShutdownMs: 60_000, keyPath, locatorPath, journalPath, allowLoopbackEgress: false },
      { [LOCAL_DAEMON_SPEC.envSessionOwners]: "1" },
    );
    expect(onArgs).not.toContain("--allow-loopback-egress");
    const ownerIdx = onArgs.indexOf("--owner-dir");
    expect(ownerIdx).toBeGreaterThan(-1);
    expect(onArgs[ownerIdx + 1]).toBe(join(rt, LOCAL_DAEMON_SPEC.ownerDir));
  });

  test("cleanLocalDaemonEnv strips all upper and lower proxy vars and sets loopback NO_PROXY", () => {
    const cleaned = cleanLocalDaemonEnv({
      PATH: "/usr/bin",
      HOME: "/tmp/home",
      HTTP_PROXY: "http://user:pass@proxy:8080",
      HTTPS_PROXY: "http://user:pass@proxy:8080",
      ALL_PROXY: "socks5://proxy:1080",
      http_proxy: "http://proxy:8080",
      https_proxy: "http://proxy:8080",
      all_proxy: "socks5://proxy:1080",
      NO_PROXY: "example.com",
    });
    expect(cleaned.PATH).toBe("/usr/bin");
    expect(cleaned.HOME).toBe("/tmp/home");
    for (const k of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) {
      expect(cleaned[k]).toBeUndefined();
    }
    expect(cleaned.NO_PROXY).toBe(LOCAL_DAEMON_SPEC.noProxyValue);
    expect(cleaned.no_proxy).toBe(LOCAL_DAEMON_SPEC.noProxyValue);
  });

  test("runtime dir and idle timeout resolution follow shared precedence", () => {
    expect(resolveLocalDaemonRuntimeDir({ BELLJAR_RUNTIME_DIR: " /rt " }, "/h")).toBe("/rt");
    expect(resolveLocalDaemonRuntimeDir({ BELLJAR_HOME: "/bh" }, "/h")).toBe(join("/bh", "run"));
    expect(resolveLocalDaemonRuntimeDir({ XDG_RUNTIME_DIR: "/xdg" }, "/h")).toBe(join("/xdg", "belljar"));
    expect(resolveLocalDaemonRuntimeDir({}, "/h")).toBe(join("/h", ".belljar", "run"));
    expect(resolveLocalDaemonIdleShutdownMs(5_000, { BELLJAR_DAEMON_IDLE_MS: "9000" })).toBe(5_000);
    expect(resolveLocalDaemonIdleShutdownMs(undefined, { BELLJAR_DAEMON_IDLE_MS: "9000" })).toBe(9_000);
    expect(resolveLocalDaemonIdleShutdownMs(undefined, { BELLJAR_DAEMON_IDLE_MS: "0" })).toBe(
      LOCAL_DAEMON_SPEC.defaultIdleShutdownMs,
    );
  });
});

test("daemon stop covers the owner drain and escalation before the SDK deadline", () => {
  expect(LOCAL_DAEMON_SPEC.stopGraceMs).toBe(13_000);
  expect(LOCAL_DAEMON_SPEC.stopCommandTimeoutMs).toBeGreaterThan(LOCAL_DAEMON_SPEC.stopGraceMs + 2_000);
});
