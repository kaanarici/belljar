// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspectChromeBinary } from "../src/chrome-binary.ts";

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

  test("comes from the app bundle without starting Chrome", () => {
    const { executable, wasStarted } = bundle("Fake Chrome");
    const expected = { version: "159.0.1.2", major: 159, productName: "Fake Chrome" };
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

  test("its digest is that of the file, also when another of the same size and time took its place", () => {
    const sha256 = (data: string | Buffer) => `sha256:${createHash("sha256").update(data).digest("hex")}`;
    const { digest, executablePath } = inspectChromeBinary();
    expect(digest).toBe(sha256(readFileSync(executablePath)));
    const script = (pad: string) => `#!/bin/sh\necho 'Google Chrome 130.0.0.1'\n# ${pad}\n`;
    const [path, other] = [join(dir, "chrome"), join(dir, "other")];
    writeFileSync(path, script("AAAA"), { mode: 0o755 });
    const { atime, mtime } = statSync(path);
    expect(inspectChromeBinary(path).digest).toBe(sha256(script("AAAA")));
    writeFileSync(other, script("BBBB"), { mode: 0o755 });
    utimesSync(other, atime, mtime);
    renameSync(other, path);
    expect(inspectChromeBinary(path).digest).toBe(sha256(script("BBBB")));
  });

  test("waits for a cold Chrome that needs seconds to answer", () => {
    const slow = join(dir, "slow-chrome");
    writeFileSync(slow, "#!/bin/sh\nsleep 2\necho 'Google Chrome 159.0.0.1'\n", { mode: 0o755 });
    expect(inspectChromeBinary(slow).major).toBe(159);
  });
});
