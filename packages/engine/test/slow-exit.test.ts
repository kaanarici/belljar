// SPDX-License-Identifier: Apache-2.0
import { expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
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
