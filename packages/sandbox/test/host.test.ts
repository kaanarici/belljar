// SPDX-License-Identifier: Apache-2.0
// What runs on for a daemon ends with it, and nothing of a daemon that lives is touched.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { isProcessAlive } from "@belljar/contracts";
import { createSessionDir } from "@belljar/engine/internal";
import { endLeftMachines } from "../src/host.ts";

const isLinux = process.platform === "linux";
const root = mkdtempSync(join(tmpdir(), "belljar-host-test-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const gone = async (pid: number) => {
  for (let i = 0; i < 60 && isProcessAlive(pid); i++) await Bun.sleep(50);
  return !isProcessAlive(pid);
};

test.if(isLinux)("the kernel ends it when the daemon is killed", async () => {
  const script = `const { start } = await import(${JSON.stringify(join(import.meta.dir, "../src/host.ts"))});
    console.log(start(["sleep", "62"]).pid);
    setInterval(() => {}, 1000);`;
  const daemon = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "inherit" });
  const { value } = await daemon.stdout.getReader().read();
  const pid = Number(new TextDecoder().decode(value));
  await Bun.sleep(100);
  expect(isProcessAlive(pid)).toBe(true);
  daemon.kill("SIGKILL");
  await daemon.exited;
  expect(await gone(pid)).toBe(true);
});

test.if(isLinux)("machines of an earlier daemon are ended, and those of a living one are not", async () => {
  const ended = Bun.spawn(["true"]);
  await ended.exited;
  /** Something that looks like the machine of this daemon. */
  const machineOf = (daemon: number, args = ["--api-sock", "api"]) => {
    const own = basename(createSessionDir("vm", root)).replace(`-${process.pid}-`, `-${daemon}-`);
    const cwd = join(root, own, "0a1b2c3d");
    mkdirSync(cwd, { recursive: true });
    return Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)", ...args], { cwd });
  };
  const [left, ours, visitor] = [machineOf(ended.pid), machineOf(process.pid), machineOf(ended.pid, [])];
  try {
    await Bun.sleep(300);
    endLeftMachines();
    await left.exited;
    expect(left.signalCode).toBe("SIGKILL");
    await Bun.sleep(100);
    expect([ours.exitCode ?? ours.signalCode, visitor.exitCode ?? visitor.signalCode]).toEqual([null, null]);
  } finally {
    for (const child of [left, ours, visitor]) child.kill("SIGKILL");
  }
});
