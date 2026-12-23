// SPDX-License-Identifier: Apache-2.0

import { expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isProcessAlive } from "@belljar/contracts";
import { launchChrome } from "../src/chrome.ts";
import { inspectChromeBinary } from "../src/chrome-binary.ts";

/** A browser and the folder made for its profile. */
function launch(binary: { executablePath: string; major: number }) {
  const profiles = () => readdirSync(tmpdir()).filter((name) => name.startsWith("belljar-profile-"));
  const before = profiles();
  const profile = { mode: "headless-new", viewport: { width: 800, height: 600 } } as const;
  const chrome = launchChrome({ ...binary, proxyPort: 9, profile });
  const [folder = ""] = profiles().filter((name) => !before.includes(name));
  expect(folder).not.toBe("");
  return { chrome, userDataDir: join(tmpdir(), folder) };
}

test("a Chrome that takes two seconds to die is still confirmed gone", async () => {
  const { chrome, userDataDir } = launch(inspectChromeBinary());
  const kill = process.kill.bind(process);
  // Frozen, it cannot leave by itself when its pipes close; the kill lands late, as on an overloaded host.
  kill(-chrome.pid, "SIGSTOP");
  const late = spyOn(process, "kill").mockImplementation((pid, signal) => {
    if (signal !== "SIGKILL") return kill(pid, signal);
    setTimeout(() => kill(pid, signal), 2_000);
    return true;
  });
  try {
    expect(await chrome.kill()).toBe(true);
    expect(isProcessAlive(chrome.pid)).toBe(false);
    expect(existsSync(userDataDir)).toBe(false);
  } finally {
    late.mockRestore();
    if (isProcessAlive(chrome.pid)) kill(-chrome.pid, "SIGKILL");
  }
}, 30_000);

test("a closed browser's profile is gone even when a helper outlives it and keeps writing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "belljar-late-helper-"));
  const executablePath = join(dir, "chrome");
  // Stands in for Chrome: a main process, and a helper in the same process group that writes to the profile.
  writeFileSync(
    executablePath,
    `#!/bin/sh
for arg in "$@"; do case "$arg" in --user-data-dir=*) profile="\${arg#*=}";; esac; done
(while :; do mkdir -p "$profile/Default/Cache" && echo x > "$profile/Default/Cache/data"; done) 2>/dev/null &
wait
`,
    { mode: 0o755 },
  );
  const { chrome, userDataDir } = launch({ executablePath, major: 158 });
  const kill = process.kill.bind(process);
  const late = spyOn(process, "kill").mockImplementation((pid, signal) => {
    if (pid !== -chrome.pid || signal !== "SIGKILL") return kill(pid, signal);
    setTimeout(() => kill(-chrome.pid, "SIGKILL"), 500);
    return kill(chrome.pid, "SIGKILL");
  });
  try {
    while (!existsSync(join(userDataDir, "Default/Cache/data"))) await Bun.sleep(5);
    expect(await chrome.kill()).toBe(true);
    await Bun.sleep(600);
    expect(existsSync(userDataDir)).toBe(false);
  } finally {
    late.mockRestore();
    rmSync(userDataDir, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
