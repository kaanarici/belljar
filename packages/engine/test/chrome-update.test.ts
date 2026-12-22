// SPDX-License-Identifier: Apache-2.0
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detectChromeExecutable } from "../src/chrome-binary.ts";
import { LocalLeaseProvider } from "../src/index.ts";

let dir = "";
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "belljar-chrome-update-"));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("a browser launched after Chrome updated itself announces the new version", async () => {
  const chrome = join(dir, "chrome.sh");
  const args = join(dir, "args");
  /** Real Chrome behind a wrapper that states `version` and records how it was launched. */
  const install = (version: string) =>
    writeFileSync(
      chrome,
      `#!/bin/sh
if [ "$1" = "--version" ]; then echo "Google Chrome ${version}"; exit 0; fi
printf '%s\\n' "$@" > "${args}"
exec "${detectChromeExecutable()}" "$@"
`,
      { mode: 0o755 },
    );
  install("158.0.0.1");
  const provider = new LocalLeaseProvider({ executablePath: chrome, warmPoolSize: 0, maxConcurrent: 1 });
  const announced = async (request: string) => {
    const deadlineMs = Date.now() + 30_000;
    const pending = await provider.acquire(
      {
        principalId: "update",
        engineDigest: provider.engineInfo.digest,
        renderProfile: { mode: "headless-new", viewport: { width: 1280, height: 720 } },
        egressPolicy: {},
        deadlineMs,
      },
      request,
      deadlineMs,
    );
    if (!pending.ok) throw new Error(pending.reason);
    const { lease } = await provider.ready(pending);
    await provider.end(lease.leaseId, lease.generation, "completed");
    return readFileSync(args, "utf8").match(/--user-agent=.*Chrome\/(\d+)/)?.[1];
  };
  try {
    expect(await announced("before")).toBe("158");
    install("159.0.0.1");
    expect(await announced("after")).toBe("159");
    expect(provider.engineInfo.version).toBe("159.0.0.1");
  } finally {
    await provider.close();
  }
}, 60_000);
