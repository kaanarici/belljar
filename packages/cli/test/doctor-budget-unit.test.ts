// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { resolveDoctorPhaseTimeoutMs } from "../src/doctor.ts";

const CLI_ENTRY = resolve(import.meta.dir, "../src/cli.ts");

describe("doctor phase timeout budgeting (Chrome-free)", () => {
  test("default mode gives each phase its own budget even after slow earlier probes", () => {
    expect(resolveDoctorPhaseTimeoutMs(1_500, 200, undefined, 7_000)).toBe(1_500);
    expect(resolveDoctorPhaseTimeoutMs(5_000, 500, undefined, 7_000, true)).toBe(5_000);
    expect(resolveDoctorPhaseTimeoutMs(1_500, 200, undefined, 7_000)).toBe(1_500);
    expect(resolveDoctorPhaseTimeoutMs(600, 200, undefined, 7_000)).toBe(600);
  });

  test("explicit total budget bounds phases down to their floor and extends launch when generous", () => {
    expect(resolveDoctorPhaseTimeoutMs(1_500, 200, 2_000, 1_200)).toBe(800);
    expect(resolveDoctorPhaseTimeoutMs(5_000, 500, 2_000, 1_200, true)).toBe(800);
    expect(resolveDoctorPhaseTimeoutMs(600, 200, 2_000, 1_200)).toBe(600);

    expect(resolveDoctorPhaseTimeoutMs(1_500, 200, 1_000, 1_500)).toBe(200);
    expect(resolveDoctorPhaseTimeoutMs(5_000, 500, 1_000, 1_500, true)).toBe(500);

    expect(resolveDoctorPhaseTimeoutMs(5_000, 500, 15_000, 2_000, true)).toBe(13_000);
    expect(resolveDoctorPhaseTimeoutMs(1_500, 200, 15_000, 2_000, false)).toBe(1_500);
  });

  test("cold fd_handoff + slow chrome --version do not starve cold_launch unless explicit timeout is set", () => {
    const dir = mkdtempSync(join(tmpdir(), "belljar-doc-budget-"));
    try {
      const script = join(dir, "slow-chrome.sh");
      writeFileSync(
        script,
        [
          "#!/bin/sh",
          'if [ "$1" = "--version" ]; then sleep 1.1; echo "Google Chrome 159.0.0.0"; exit 0; fi',
          "sleep 1.4",
          'echo "reached-after-1400ms" >&2',
          "exit 1",
          "",
        ].join("\n"),
        { mode: 0o755 },
      );
      const runDir = join(dir, "run");
      const coldTmp = join(dir, "tmp");
      mkdirSync(runDir, { recursive: true });
      mkdirSync(coldTmp, { recursive: true });

      const baseEnv: NodeJS.ProcessEnv = {
        ...process.env,
        TMPDIR: coldTmp,
        BELLJAR_RUNTIME_DIR: runDir,
        BELLJAR_CHROME_PATH: script,
      };
      delete baseEnv.BELLJAR_FDPASS_LIB;
      delete baseEnv.BELLJAR_DOCTOR_TIMEOUT_MS;

      const defaultRun = spawnSync(process.execPath, [CLI_ENTRY, "doctor", "--json"], {
        encoding: "utf8",
        timeout: 15_000,
        env: baseEnv,
      });
      const defaultReport = JSON.parse(defaultRun.stdout) as {
        checks: Array<{ name: string; ok: boolean; reason?: string; detail: string }>;
      };
      const defaultLaunch = defaultReport.checks.find((c) => c.name === "cold_launch");
      expect(defaultLaunch?.ok).toBe(false);
      expect(defaultLaunch?.reason).toBe("chrome_launch_crashed");
      expect(defaultLaunch?.detail).toContain("reached-after-1400ms");

      const tightRun = spawnSync(process.execPath, [CLI_ENTRY, "doctor", "--json"], {
        encoding: "utf8",
        timeout: 15_000,
        env: { ...baseEnv, BELLJAR_DOCTOR_TIMEOUT_MS: "1800" },
      });
      const tightReport = JSON.parse(tightRun.stdout) as {
        checks: Array<{ name: string; ok: boolean; reason?: string; detail: string }>;
      };
      const tightLaunch = tightReport.checks.find((c) => c.name === "cold_launch");
      expect(tightLaunch?.ok).toBe(false);
      expect(tightLaunch?.reason).toBe("chrome_launch_timeout");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);
});
