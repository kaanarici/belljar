// SPDX-License-Identifier: Apache-2.0
// `belljar doctor`: every fault has a name and a way to fix it, and a machine that cannot browse is not healthy.
import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { inspectChromeBinary, isProcessGroupAlive, signalProcessGroup } from "@belljar/engine";
import {
  assertNoneLeft,
  assertSandboxAllowed,
  check,
  inspectSandbox,
  launchFailure,
  leftOf,
  slowLaunch,
  tryStateDir,
} from "../src/doctor.ts";
import { until } from "../src/lock.ts";
import { scratch } from "./cli-harness.ts";

const dir = scratch();
const script = (name: string, ...lines: string[]) => {
  const path = join(dir, name);
  writeFileSync(path, ["#!/bin/sh", ...lines, ""].join("\n"), { mode: 0o755 });
  return path;
};
/** What one check says is wrong. Whatever it is, there is a hint. */
async function wrong(work: () => string | Promise<string>) {
  const { ok, reason, detail, hint } = await check("it", work);
  expect([ok, Boolean(hint)]).toEqual([false, true]);
  return { reason, detail };
}

describe("a fault", () => {
  test("of the state directory", async () => {
    expect(tryStateDir(join(dir, "new", "state"))).toContain("verified");
    const file = script("a-file");
    expect((await wrong(() => tryStateDir(join(file, "sub")))).reason).toBe("state_dir_unavailable");
    const locked = join(dir, "locked");
    mkdirSync(locked, { mode: 0o500 });
    expect((await wrong(() => tryStateDir(join(locked, "sub")))).reason).toBe("state_dir_read_only");
    chmodSync(locked, 0o700);
  });

  test("of a launch", async () => {
    const reason = async (message: string) =>
      (await wrong(() => Promise.reject(launchFailure(new Error(message))))).reason;
    expect(await reason("Running as root without --no-sandbox is not supported")).toBe("running_as_root");
    expect(await reason("No usable sandbox! Update your kernel")).toBe("user_namespaces_disabled");
    expect(await reason("Slot creation deadline expired")).toBe("chrome_launch_timeout");
    expect(await reason("exit 127: libnss3.so")).toBe("chrome_launch_crashed");
    expect((await wrong(() => `${assertSandboxAllowed(0)}`)).reason).toBe("running_as_root");
    expect(launchFailure(new Error("timed out"), 20_000).message).toBe("timed out (after 20.0 s)");
    // It started, but a session would not have waited for it.
    expect([slowLaunch(15_000), slowLaunch(17_300)]).toEqual([
      undefined,
      expect.stringContaining("took 17.3 s to start, and a session waits 15.0 s"),
    ]);
  });

  test("of the sandbox, also when a wrapper turned it off", async () => {
    const [started, chrome] = [join(dir, "started"), script("chrome", `touch "${dir}/started"`, "sleep 30")];
    const wrapper = spawn(script("wrapper", `"${chrome}" --no-sandbox &`, "wait"), {
      ...{ detached: true, stdio: "ignore" },
    });
    const group = wrapper.pid ?? 0;
    try {
      expect(await until(() => existsSync(started), 5_000)).toBe(true);
      const { reason, detail } = await wrong(() => inspectSandbox(group));
      expect(reason).toBe("sandbox_disabled");
      expect(detail).toContain("--no-sandbox");
    } finally {
      signalProcessGroup(group);
    }
  });

  test("of a process that outlives its Chrome, which is then killed", async () => {
    const leader = spawn("/bin/sh", ["-c", "sleep 20 & exit 0"], { detached: true, stdio: "ignore" });
    const group = leader.pid ?? 0;
    await once(leader, "exit");
    expect(isProcessGroupAlive(group)).toBe(true);
    const left = await leftOf([group], 120);
    expect(left.length).toBeGreaterThan(0);
    expect((await wrong(() => assertNoneLeft(left))).reason).toBe("process_group_leaked");
    expect(await until(() => !isProcessGroupAlive(group), 2_000)).toBe(true);
    expect(assertNoneLeft(await leftOf([group], 120))).toStartWith("0 leaked");
  });
});

describe("belljar doctor", () => {
  const env = { ...process.env, HOME: dir, BELLJAR_RUNTIME_DIR: join(dir, "run") };
  async function doctor(more: object, ...flags: string[]) {
    const cli = resolve(import.meta.dir, "../src/cli.ts");
    const child = Bun.spawn([process.execPath, cli, "doctor", ...flags], {
      env: { ...env, ...more },
      ...{ stdout: "pipe", stderr: "inherit", timeout: 60_000, killSignal: "SIGKILL" },
    });
    return { out: await new Response(child.stdout).text(), code: await child.exited };
  }
  /** The checks it made, and what failed. */
  async function report(more: object) {
    const { out, code } = await doctor(more, "--json");
    const { checks, ok, warnings } = JSON.parse(out) as {
      ok: boolean;
      checks: { name: string; reason?: string }[];
      warnings: string[];
    };
    const failed = checks.filter(({ reason }) => reason);
    expect([ok, code]).toEqual(failed.length ? [false, 1] : [true, 0]);
    return { names: checks.map(({ name }) => name), failed, warnings };
  }

  test("names what is wrong with a Chrome that crashes at once, at launch, or cannot load a page", async () => {
    const crash = script("crash", "echo 'fatal: boom' >&2", "exit 1");
    expect((await report({ BELLJAR_CHROME_PATH: crash })).failed).toEqual([
      expect.objectContaining({ name: "chrome_binary", reason: "chrome_version_failed" }),
    ]);
    const isAsked = 'if [ "$1" = "--version" ]; then echo "Google Chrome 159.0.0.0"; exit 0; fi';
    const late = script("crash-later", isAsked, "sleep 1", "echo 'boom at launch' >&2", "exit 1");
    const { failed } = await report({ BELLJAR_CHROME_PATH: late });
    expect(failed[0]).toMatchObject({ name: "cold_launch", reason: "chrome_launch_crashed" });
    expect(JSON.stringify(failed[0])).toContain("boom at launch");
    // It starts, stays in its sandbox and refuses blocked sites. And it says that it is another browser.
    const { executablePath } = inspectChromeBinary();
    const offline = script("chromium", `exec "${executablePath}" "$@" --proxy-server=127.0.0.1:9`);
    expect(await report({ BELLJAR_CHROME_PATH: offline })).toMatchObject({
      failed: [{ name: "allowed_page", reason: "allowed_page_failed" }],
      warnings: [expect.stringContaining("not Google Chrome")],
    });
  }, 60_000);

  test("waits for a Chrome that is slow to start, and says how long it took", async () => {
    const { executablePath } = inspectChromeBinary();
    const isAsked = `[ "$1" = "--version" ] || sleep 6`;
    const slow = script("slow-chrome", isAsked, `exec "${executablePath}" "$@"`);
    const { out, code } = await doctor({ BELLJAR_CHROME_PATH: slow });
    expect([code, out]).toEqual([
      0,
      expect.stringMatching(/\[PASS\] cold_launch: Chrome was ready in \d+\.\d s/),
    ]);
    expect(Number(/ready in ([\d.]+) s/.exec(out)?.[1])).toBeGreaterThan(6);
  }, 90_000);

  test("fails where it cannot keep its state", async () => {
    const home = join(dir, "read-only-home");
    mkdirSync(home, { mode: 0o500 });
    const nowhere = { BELLJAR_RUNTIME_DIR: undefined, BELLJAR_HOME: undefined, XDG_RUNTIME_DIR: undefined };
    const { failed } = await report({
      HOME: home,
      BELLJAR_CHROME_PATH: script("none", "exit 1"),
      ...nowhere,
    });
    expect(failed[0]).toMatchObject({ name: "state_dir", reason: "state_dir_read_only" });
    chmodSync(home, 0o700);
  });

  test("passes on this machine, for scripts and for people", async () => {
    const names = ["state_dir", "chrome_binary", "cold_launch", "sandbox", "deny_all_egress", "allowed_page"];
    expect(await report({})).toMatchObject({ names: [...names, "process_reap"], failed: [] });
    const { out, code } = await doctor({});
    expect(code).toBe(0);
    for (const name of [...names, "process_reap"]) expect(out).toContain(`[PASS] ${name}:`);
    expect(out).toContain("Chrome: ");
  }, 60_000);
});
