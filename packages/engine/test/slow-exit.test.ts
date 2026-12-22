// SPDX-License-Identifier: Apache-2.0
import { expect, spyOn, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchChrome } from "../src/chrome.ts";
import { inspectChromeBinary } from "../src/chrome-binary.ts";
import { isProcessAlive } from "../src/process-group.ts";

test("a Chrome that takes two seconds to die is still confirmed gone", async () => {
  const profiles = () => readdirSync(tmpdir()).filter((name) => name.startsWith("belljar-profile-"));
  const before = profiles();
  const chrome = launchChrome({
    ...inspectChromeBinary(),
    proxyPort: 9,
    profile: { mode: "headless-new", viewport: { width: 800, height: 600 } },
  });
  const [folder = ""] = profiles().filter((name) => !before.includes(name));
  const kill = process.kill.bind(process);
  // Frozen, it cannot leave by itself when its pipes close; the kill lands late, as on an overloaded host.
  kill(-chrome.pid, "SIGSTOP");
  const late = spyOn(process, "kill").mockImplementation((pid, signal) => {
    if (signal !== "SIGKILL") return kill(pid, signal);
    setTimeout(() => kill(pid, signal), 2_000);
    return true;
  });
  try {
    expect(folder).not.toBe("");
    expect(await chrome.kill()).toBe(true);
    expect(isProcessAlive(chrome.pid)).toBe(false);
    expect(existsSync(join(tmpdir(), folder))).toBe(false);
  } finally {
    late.mockRestore();
    if (isProcessAlive(chrome.pid)) kill(-chrome.pid, "SIGKILL");
  }
}, 30_000);
