// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspectChromeBinary, inspectChromeBinaryAsync } from "../src/chrome-binary.ts";

describe("Chrome version", () => {
  let dir = "";
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "belljar-chrome-version-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /** A fake Chrome that records being started, inside an app bundle whose plist names `plistExecutable`. */
  function bundle(plistExecutable: string) {
    const contents = join(dir, "Fake Chrome.app", "Contents");
    const executable = join(contents, "MacOS", "Fake Chrome");
    const started = join(dir, "started");
    mkdirSync(join(contents, "MacOS"), { recursive: true });
    writeFileSync(executable, `#!/bin/sh\ntouch "${started}"\necho "Asked Chrome 2.0.0.1"\n`, {
      mode: 0o755,
    });
    writeFileSync(
      join(contents, "Info.plist"),
      `<plist><dict><key>CFBundleDisplayName</key>\n\t<string>Fake Chrome</string>
<key>CFBundleExecutable</key><string>${plistExecutable}</string>
<key>CFBundleShortVersionString</key>\n\t<string>159.0.1.2</string></dict></plist>`,
    );
    return { executable, wasStarted: () => existsSync(started) };
  }

  test("comes from the app bundle without starting Chrome", async () => {
    const { executable, wasStarted } = bundle("Fake Chrome");
    const expected = { version: "159.0.1.2", major: 159, productName: "Fake Chrome" };
    expect(await inspectChromeBinaryAsync(executable)).toMatchObject(expected);
    expect(inspectChromeBinary(executable)).toMatchObject(expected);
    expect(wasStarted()).toBe(false);
  });

  test("comes from Chrome itself when the bundle describes another executable", () => {
    const { executable, wasStarted } = bundle("Something Else");
    expect(inspectChromeBinary(executable)).toMatchObject({
      version: "2.0.0.1",
      productName: "Asked Chrome",
    });
    expect(wasStarted()).toBe(true);
  });

  test("waits for a cold Chrome that needs seconds to answer", () => {
    const slow = join(dir, "slow-chrome");
    writeFileSync(slow, "#!/bin/sh\nsleep 2\necho 'Google Chrome 159.0.0.1'\n", { mode: 0o755 });
    expect(inspectChromeBinary(slow).major).toBe(159);
  });
});
