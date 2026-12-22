// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createProfileDir, sweepOrphanedProfiles } from "../src/profile-dirs.ts";

let root = "";
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "belljar-sweep-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const deadPid = async () => {
  const child = Bun.spawn(["true"]);
  await child.exited;
  return child.pid;
};

test("removes only this host's profiles whose process is gone", async () => {
  const live = createProfileDir(root);
  const pid = await deadPid();
  const as = (from: string, to: string) => join(root, basename(live).replace(from, to));
  const orphan = as(`-${process.pid}-`, `-${pid}-`);
  const otherHost = as(/profile-([0-9a-f]{8})/.exec(live)?.[1] ?? "", "00000000").replace(
    `-${process.pid}-`,
    `-${pid}-`,
  );
  const unrelated = join(root, `someone-elses-profile-${pid}`);
  const target = join(root, "target");
  const link = orphan.replace(/.{6}$/, "Linked");
  for (const dir of [orphan, otherHost, unrelated, target])
    mkdirSync(join(dir, "Default"), { recursive: true });
  symlinkSync(target, link);

  expect(await sweepOrphanedProfiles(root)).toBe(1);
  expect(existsSync(orphan)).toBe(false);
  for (const kept of [live, otherHost, unrelated, join(target, "Default"), link])
    expect(existsSync(kept)).toBe(true);
});

test("a process killed with a browser open leaves nothing once Belljar runs again", async () => {
  const entry = join(import.meta.dir, "../src/index.ts");
  const run = (hold: boolean) =>
    Bun.spawn(
      [
        process.execPath,
        "-e",
        `const { LocalLeaseProvider } = await import(${JSON.stringify(entry)});
const p = new LocalLeaseProvider({ warmPoolSize: 1, maxConcurrent: 1 });
await p.warmup({ mode: "headless-new", viewport: { width: 1280, height: 720 } }, 1);
console.log("open");
${hold ? "await Bun.sleep(60_000);" : "await Bun.sleep(500); await p.close();"}`,
      ],
      { env: { ...process.env, TMPDIR: root }, stdout: "pipe", stderr: "inherit" },
    );
  const profiles = () => readdirSync(root).filter((n) => n.startsWith("belljar-profile-"));
  const crashed = run(true);
  const reader = crashed.stdout.getReader();
  await reader.read();
  crashed.kill("SIGKILL");
  await crashed.exited;
  expect(profiles().length).toBe(1);
  await Bun.sleep(500);
  await run(false).exited;
  expect(profiles()).toEqual([]);
}, 60_000);
