// SPDX-License-Identifier: Apache-2.0
import { expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchChromeProcess } from "../src/chrome.ts";

test("a Chrome that takes two seconds to die is still confirmed gone", async () => {
  const chrome = launchChromeProcess({
    proxyPort: 9,
    renderProfile: { mode: "headless-new", viewport: { width: 800, height: 600 } },
  });
  const kill = process.kill.bind(process);
  // Frozen, it cannot leave by itself when its pipes close; the kill lands late, as on an overloaded host.
  kill(-chrome.pid, "SIGSTOP");
  const late = spyOn(process, "kill").mockImplementation((pid, signal) => {
    if (signal !== "SIGKILL") return kill(pid, signal);
    setTimeout(() => kill(pid, signal), 2_000);
    return true;
  });
  try {
    expect(await chrome.killAndReap()).toEqual({ exited: true });
    expect(existsSync(chrome.userDataDir)).toBe(false);
  } finally {
    late.mockRestore();
    if (chrome.process.exitCode === null && chrome.process.signalCode === null) kill(-chrome.pid, "SIGKILL");
    await chrome.exited;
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
  const chrome = launchChromeProcess({
    executablePath,
    userAgent: "test",
    proxyPort: 9,
    renderProfile: { mode: "headless-new" },
  });
  const kill = process.kill.bind(process);
  const late = spyOn(process, "kill").mockImplementation((pid, signal) => {
    if (pid !== -chrome.pid || signal !== "SIGKILL") return kill(pid, signal);
    setTimeout(() => kill(-chrome.pid, "SIGKILL"), 500);
    return kill(chrome.pid, "SIGKILL");
  });
  try {
    while (!existsSync(join(chrome.userDataDir, "Default/Cache/data"))) await Bun.sleep(5);
    expect(await chrome.killAndReap()).toEqual({ exited: true });
    await Bun.sleep(600);
    expect(existsSync(chrome.userDataDir)).toBe(false);
  } finally {
    late.mockRestore();
    rmSync(chrome.userDataDir, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
