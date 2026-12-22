// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  type ChromeBinaryProbeError,
  inspectChromeBinary,
  isProcessAlive,
  isProcessGroupAlive,
  signalProcessGroup,
} from "@belljar/engine";
import { readSkill } from "../src/cli.ts";
import {
  classifyLaunchFailure,
  inspectLiveSandbox,
  preflightSandbox,
  probeManagedNetnsHelper,
  probeStateDir,
  verifyProcessGroupReap,
} from "../src/doctor-probes.ts";
import { isCompiledBinary, resolveSelfInvocation } from "../src/self-exec.ts";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const CLI_ENTRY = resolve(import.meta.dir, "../src/cli.ts");

function runCliProc(
  args: string[],
  envOverrides: Record<string, string | undefined>,
): { status: number; stdout: string; stderr: string; elapsedMs: number } {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const [k, v] of Object.entries(envOverrides)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  const t0 = performance.now();
  const res = spawnSync(process.execPath, [CLI_ENTRY, ...args], {
    encoding: "utf8",
    timeout: 15_000,
    env,
  });
  return {
    status: res.status ?? -1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
    elapsedMs: Math.round(performance.now() - t0),
  };
}

describe("packaging self-exec and embedded assets", () => {
  test("readSkill() returns exact embedded SKILL.md bytes without filesystem lookup", () => {
    const res = readSkill();
    expect(res.ok).toBe(true);
    if (res.ok) {
      const disk = readFileSync(join(REPO_ROOT, "skills/belljar/SKILL.md"), "utf8");
      expect(res.text).toBe(disk);
    }
  });

  test("resolveSelfInvocation distinguishes source checkout from compiled /$bunfs executable", () => {
    expect(isCompiledBinary("file:///$bunfs/root/belljar", "/$bunfs/root")).toBe(true);
    expect(isCompiledBinary("file:///repo/packages/cli/src/self-exec.ts", "/repo/packages/cli/src")).toBe(
      false,
    );

    const compiled = resolveSelfInvocation(["mcp", "--allow", "https://a.test"], {
      execPath: "/opt/belljar/bin/belljar",
      moduleUrl: "file:///$bunfs/root/belljar",
      moduleDir: "/$bunfs/root",
    });
    expect(compiled).toEqual({
      command: "/opt/belljar/bin/belljar",
      args: ["mcp", "--allow", "https://a.test"],
      compiled: true,
    });

    const source = resolveSelfInvocation(["daemon", "--port", "0"]);
    expect(source.compiled).toBe(false);
    expect(source.command).toBe(process.execPath);
    expect(source.args[0]).toBe(CLI_ENTRY);
    expect(source.args.slice(1)).toEqual(["daemon", "--port", "0"]);
  });
});

describe("engine version probe and whole-group process reap", () => {
  test("a Chrome that is missing, broken, crashing or hanging is named, and leaves no process behind", () => {
    const dir = mkdtempSync(join(tmpdir(), "belljar-probe-"));
    const inspect = (name: string, content?: string, mode = 0o755) => {
      const path = join(dir, name);
      if (content !== undefined) writeFileSync(path, content, { mode });
      try {
        return inspectChromeBinary(path, { versionTimeoutMs: 400 }).version;
      } catch (error) {
        const { reason, message } = error as ChromeBinaryProbeError;
        return `${reason}: ${message}`;
      }
    };
    try {
      expect(inspect("missing")).toStartWith("chrome_missing");
      expect(inspect("not-executable", "not a chrome binary\n", 0o644)).toStartWith("chrome_corrupt");
      expect(inspect("no-program", "\0not-a-valid-mach-o-or-elf\n")).toStartWith("chrome_corrupt");
      expect(inspect("no-version", "#!/bin/sh\necho 'not-a-version'\n")).toStartWith("chrome_corrupt");
      const crash = inspect("crash", "#!/bin/sh\necho 'fatal: boom' >&2\nexit 1\n");
      expect(crash).toStartWith("chrome_version_failed");
      expect(crash).toContain("fatal: boom");

      const childPid = join(dir, "child.pid");
      const startedAt = performance.now();
      expect(inspect("hang", `#!/bin/sh\nsleep 30 &\necho $! > "${childPid}"\nwait\n`)).toStartWith(
        "chrome_version_timeout",
      );
      expect(performance.now() - startedAt).toBeLessThan(1_800);
      const pid = Number(readFileSync(childPid, "utf8"));
      expect(pid).toBeGreaterThan(0);
      Bun.sleepSync(80);
      const isLeft = isProcessAlive(pid);
      if (isLeft) process.kill(pid, "SIGKILL");
      expect(isLeft).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("inspectLiveSandbox catches --no-sandbox on a child process spawned by a wrapper", async () => {
    const dir = mkdtempSync(join(tmpdir(), "belljar-sandbox-wrap-"));
    const readyFile = join(dir, "ready");
    const fakeChrome = join(dir, "fake-chrome.sh");
    const wrapper = join(dir, "wrapper.sh");
    writeFileSync(fakeChrome, `#!/bin/sh\ntouch "${readyFile}"\nsleep 30\n`, { mode: 0o755 });
    writeFileSync(wrapper, `#!/bin/sh\n"${fakeChrome}" --no-sandbox &\nwait\n`, { mode: 0o755 });
    const proc = spawn(wrapper, [], { detached: true, stdio: "ignore" });
    const pgid = proc.pid!;
    try {
      const deadline = Date.now() + 2_000;
      while (Date.now() < deadline) {
        try {
          readFileSync(readyFile);
          break;
        } catch {
          await new Promise((r) => setTimeout(r, 20));
        }
      }
      const check = inspectLiveSandbox(pgid);
      expect(check.ok).toBe(false);
      expect(check.reason).toBe("sandbox_disabled");
      expect(check.detail).toContain("--no-sandbox");
    } finally {
      signalProcessGroup(pgid, "SIGKILL");
      await new Promise((r) => setTimeout(r, 80));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("verifyProcessGroupReap detects a surviving child after its process-group leader exits", async () => {
    // Leader spawns a background sleeper in the same process group and exits immediately.
    const child = spawn("/bin/sh", ["-c", "sleep 20 & exit 0"], {
      detached: true,
      stdio: "ignore",
    });
    const pgid = child.pid!;
    await new Promise<void>((done) => child.once("exit", () => done()));
    // Leader is dead, but its child in -pgid is still alive!
    expect(isProcessGroupAlive(pgid)).toBe(true);
    try {
      const res = await verifyProcessGroupReap([pgid], 120);
      expect(res.check.ok).toBe(false);
      expect(res.check.reason).toBe("process_group_leaked");
      expect(res.leakedPids.length).toBeGreaterThan(0);
    } finally {
      signalProcessGroup(pgid, "SIGKILL");
      await new Promise((r) => setTimeout(r, 80));
    }
    expect(isProcessGroupAlive(pgid)).toBe(false);
  });
});

describe("doctor probes and faults (<=3s)", () => {
  test("probeStateDir verifies write/sync/remove and catches read-only directories", () => {
    const dir = mkdtempSync(join(tmpdir(), "belljar-state-"));
    const roDir = join(dir, "ro");
    try {
      const ok = probeStateDir(join(dir, "rw"));
      expect(ok.ok).toBe(true);

      const writable = join(dir, "ro-parent");
      writeFileSync(roDir, "file-blocks-mkdir");
      const notDir = probeStateDir(join(roDir, "sub"));
      expect(notDir.ok).toBe(false);

      const ro = join(dir, "readonly");
      spawnSync("mkdir", ["-p", ro]);
      chmodSync(ro, 0o500);
      const fail = probeStateDir(join(ro, "nested"));
      expect(fail.ok).toBe(false);
      expect(fail.reason).toBe("state_dir_read_only");
      expect(fail.hint).toBeTruthy();
      chmodSync(ro, 0o700);
      expect(writable).toBeTruthy();
    } finally {
      chmodSync(dir, 0o700);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("managed netns and sandbox classification return distinct reasons and hints", async () => {
    const missingSock = await probeManagedNetnsHelper(join(tmpdir(), `missing-${Date.now()}.sock`), "linux");
    expect(missingSock.ok).toBe(false);
    expect(missingSock.reason).toBe("netns_helper_unavailable");
    expect(missingSock.hint).toBeTruthy();

    const macManaged = await probeManagedNetnsHelper(undefined, "darwin");
    expect(macManaged.ok).toBe(false);
    expect(macManaged.reason).toBe("netns_helper_unavailable");

    const rootCheck = preflightSandbox("linux", 0);
    expect(rootCheck).not.toBeNull();
    expect(rootCheck?.ok).toBe(false);
    expect(rootCheck?.reason).toBe("running_as_root");

    expect(
      classifyLaunchFailure(new Error("Running as root without --no-sandbox is not supported"), 0).reason,
    ).toBe("running_as_root");
    expect(classifyLaunchFailure(new Error("No usable sandbox! Update your kernel"), 0).reason).toBe(
      "user_namespaces_disabled",
    );
    expect(classifyLaunchFailure(new Error("Slot creation deadline expired"), 0).reason).toBe(
      "chrome_launch_timeout",
    );
  });
});

describe("doctor CLI", () => {
  test("CLI doctor diagnoses faults within 3s and passes healthy in both human and JSON modes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "belljar-doc-cli-"));
    const home = join(dir, "home");
    const roHome = join(dir, "ro-home");
    const hang = join(dir, "hang.sh");
    const crash = join(dir, "crash.sh");
    const marker = join(dir, "chrome-invoked");
    const spyChrome = join(dir, "spy-chrome.sh");
    try {
      spawnSync("mkdir", ["-p", home, roHome]);
      const hangChildPidFile = join(dir, "cli-hang-child.pid");
      writeFileSync(hang, `#!/bin/sh\nsleep 30 &\necho $! > "${hangChildPidFile}"\nwait\n`, { mode: 0o755 });
      writeFileSync(crash, "#!/bin/sh\necho 'fatal: boom' >&2\nexit 1\n", { mode: 0o755 });
      writeFileSync(spyChrome, `#!/bin/sh\ntouch "${marker}"\necho "Google Chrome 159.0.0.0"\n`, {
        mode: 0o755,
      });

      // Managed mode without helper MUST fail with netns_helper_unavailable BEFORE touching Chrome.
      const managed = runCliProc(["doctor", "--managed", "--json"], {
        HOME: home,
        BELLJAR_RUNTIME_DIR: join(home, "run"),
        BELLJAR_CHROME_PATH: spyChrome,
        BELLJAR_NETNS_HELPER_SOCKET: join(dir, "missing.sock"),
      });
      expect(managed.status).toBe(1);
      expect(managed.elapsedMs).toBeLessThan(3_000);
      const managedJson = JSON.parse(managed.stdout) as {
        ok: boolean;
        checks: Array<{ name: string; ok: boolean; reason?: string; hint?: string }>;
      };
      expect(managedJson.ok).toBe(false);
      expect(managedJson.checks).toContainEqual(
        expect.objectContaining({ name: "managed_netns", ok: false, reason: "netns_helper_unavailable" }),
      );
      expect(spawnSync("test", ["-e", marker]).status).not.toBe(0);

      // A hanging --version ends with the caller's time budget. Without one, doctor waits as long as a
      // launch would, so a slow Chrome is never reported as hung.
      const hangRes = runCliProc(["doctor", "--json"], {
        HOME: home,
        BELLJAR_DOCTOR_TIMEOUT_MS: "1500",
        BELLJAR_RUNTIME_DIR: join(home, "run"),
        BELLJAR_CHROME_PATH: hang,
      });
      expect(hangRes.status).toBe(1);
      expect(hangRes.elapsedMs).toBeLessThan(3_000);
      expect(JSON.parse(hangRes.stdout).checks).toContainEqual(
        expect.objectContaining({ name: "chrome_binary", ok: false, reason: "chrome_version_timeout" }),
      );
      const hangChildPid = Number(readFileSync(hangChildPidFile, "utf8").trim());
      expect(hangChildPid).toBeGreaterThan(0);
      try {
        // SIGKILL lands just after doctor exits; a child that escaped it would sleep for 30 s.
        const goneBy = Date.now() + 1_000;
        while (isProcessAlive(hangChildPid) && Date.now() < goneBy) await Bun.sleep(10);
        expect(isProcessAlive(hangChildPid)).toBe(false);
      } finally {
        if (isProcessAlive(hangChildPid)) process.kill(hangChildPid, "SIGKILL");
      }

      // Crashing --version must finish within 3s.
      const crashRes = runCliProc(["doctor", "--json"], {
        HOME: home,
        BELLJAR_RUNTIME_DIR: join(home, "run"),
        BELLJAR_CHROME_PATH: crash,
      });
      expect(crashRes.status).toBe(1);
      expect(crashRes.elapsedMs).toBeLessThan(3_000);
      expect(JSON.parse(crashRes.stdout).checks).toContainEqual(
        expect.objectContaining({ name: "chrome_binary", ok: false, reason: "chrome_version_failed" }),
      );

      // Read-only state dir must fail (no false green!).
      chmodSync(roHome, 0o500);
      const roRes = runCliProc(["doctor", "--json"], {
        HOME: roHome,
        BELLJAR_RUNTIME_DIR: undefined,
        BELLJAR_HOME: undefined,
        XDG_RUNTIME_DIR: undefined,
      });
      chmodSync(roHome, 0o700);
      expect(roRes.status).toBe(1);
      expect(roRes.elapsedMs).toBeLessThan(3_000);
      expect(JSON.parse(roRes.stdout).checks).toContainEqual(
        expect.objectContaining({ name: "state_dir", ok: false, reason: "state_dir_read_only" }),
      );

      // Chrome starts, stays sandboxed and refuses blocked sites, yet cannot load a page: not healthy.
      const cannotBrowse = join(dir, "cannot-browse.sh");
      const realChrome = inspectChromeBinary().executablePath;
      writeFileSync(cannotBrowse, `#!/bin/sh\nexec "${realChrome}" "$@" --proxy-server=127.0.0.1:9\n`, {
        mode: 0o755,
      });
      const offline = runCliProc(["doctor", "--json"], {
        HOME: home,
        BELLJAR_RUNTIME_DIR: join(home, "run"),
        BELLJAR_CHROME_PATH: cannotBrowse,
      });
      expect(offline.status, offline.stdout).toBe(1);
      expect(
        (JSON.parse(offline.stdout).checks as { name: string; ok: boolean }[]).filter((c) => !c.ok),
      ).toEqual([expect.objectContaining({ name: "allowed_page", reason: "allowed_page_failed" })]);

      // Healthy doctor (JSON and human).
      const healthyJson = runCliProc(["doctor", "--json"], {
        HOME: home,
        BELLJAR_RUNTIME_DIR: join(home, "run"),
        BELLJAR_CHROME_PATH: undefined,
      });
      expect(healthyJson.status, healthyJson.stderr || healthyJson.stdout).toBe(0);
      expect(healthyJson.elapsedMs).toBeLessThan(3_000);
      const parsed = JSON.parse(healthyJson.stdout) as {
        ok: boolean;
        checks: Array<{ name: string; ok: boolean }>;
      };
      expect(parsed.ok).toBe(true);
      expect(parsed.checks.map((c) => c.name)).toEqual([
        "state_dir",
        "chrome_binary",
        "cold_launch",
        "sandbox",
        "deny_all_egress",
        "allowed_page",
        "process_reap",
      ]);

      const healthyHuman = runCliProc(["doctor"], {
        HOME: home,
        BELLJAR_RUNTIME_DIR: join(home, "run"),
        BELLJAR_CHROME_PATH: undefined,
      });
      expect(healthyHuman.status).toBe(0);
      expect(healthyHuman.elapsedMs).toBeLessThan(3_000);
      expect(healthyHuman.stdout).toContain("[PASS] state_dir");
      expect(healthyHuman.stdout).toContain("[PASS] process_reap");
    } finally {
      chmodSync(roHome, 0o700);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
