// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { isProcessAlive } from "../src/process-group.ts";
import { createSessionDir, sweepOrphanedSessionDirs } from "../src/session-dirs.ts";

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
  const live = createSessionDir("profile", root);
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

  expect(await sweepOrphanedSessionDirs(root)).toBe(1);
  expect(existsSync(orphan)).toBe(false);
  for (const kept of [live, otherHost, unrelated, join(target, "Default"), link])
    expect(existsSync(kept)).toBe(true);
});

test("one directory that cannot be removed does not protect the others", async () => {
  const pid = await deadPid();
  const names = (["profile", "extension", "downloads", "export"] as const).map((kind) =>
    createSessionDir(kind, root).replace(`-${process.pid}-`, `-${pid}-`),
  );
  for (const dir of names) mkdirSync(join(dir, "inside"), { recursive: true });
  const stuck = names[0] ?? "";
  chmodSync(stuck, 0o500);
  try {
    expect(await sweepOrphanedSessionDirs(root)).toBe(4);
    expect(names.map((dir) => existsSync(dir))).toEqual([true, false, false, false]);
  } finally {
    chmodSync(stuck, 0o700);
  }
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

test("a process we may not signal counts as alive, a missing one does not", () => {
  const refusal = (code: string) => () => {
    throw Object.assign(new Error(code), { code });
  };
  const kill = spyOn(process, "kill").mockImplementation(refusal("EPERM"));
  try {
    expect(isProcessAlive(4321)).toBe(true);
    kill.mockImplementation(refusal("ESRCH"));
    expect(isProcessAlive(4321)).toBe(false);
  } finally {
    kill.mockRestore();
  }
});

test("a directory that comes back after a sweep that found nothing is still removed", async () => {
  const orphan = createSessionDir("profile", root).replace(`-${process.pid}-`, `-${await deadPid()}-`);
  const code = `const { sweepOrphanedSessionDirsOnce } = await import(${JSON.stringify(join(import.meta.dir, "../src/session-dirs.ts"))});
const { existsSync, mkdirSync } = await import("node:fs");
sweepOrphanedSessionDirsOnce();
await Bun.sleep(300);
mkdirSync(${JSON.stringify(orphan)});
const deadline = Date.now() + 10_000;
while (existsSync(${JSON.stringify(orphan)}) && Date.now() < deadline) await Bun.sleep(50);
console.log(existsSync(${JSON.stringify(orphan)}));`;
  const child = Bun.spawn([process.execPath, "-e", code], {
    env: { ...process.env, TMPDIR: root },
    stdout: "pipe",
    stderr: "inherit",
  });
  expect((await new Response(child.stdout).text()).trim()).toBe("false");
}, 30_000);

// Like two containers with one hostname and a shared temp directory: the other side cannot see our pid.
test.skipIf(process.platform !== "linux")(
  "a separate process namespace never removes a live profile",
  async () => {
    const live = createSessionDir("profile", root);
    const code = `const { sweepOrphanedSessionDirs } = await import(${JSON.stringify(join(import.meta.dir, "../src/session-dirs.ts"))});
let seen = true; try { process.kill(${process.pid}, 0); } catch { seen = false; }
console.log(JSON.stringify({ seen, removed: await sweepOrphanedSessionDirs(${JSON.stringify(root)}) }));`;
    const other = Bun.spawn(
      [
        "unshare",
        "--user",
        "--map-current-user",
        "--pid",
        "--fork",
        "--mount-proc",
        process.execPath,
        "-e",
        code,
      ],
      { stdout: "pipe", stderr: "inherit" },
    );
    const out = await new Response(other.stdout).text();
    expect(await other.exited).toBe(0);
    expect(JSON.parse(out)).toEqual({ seen: false, removed: 0 });
    expect(existsSync(live)).toBe(true);
  },
);
