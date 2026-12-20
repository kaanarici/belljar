// SPDX-License-Identifier: Apache-2.0
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { openFdPass } from "@belljar/daemon/fdpass";
import { type BinaryTarget, hostBinaryTarget } from "../scripts/build-binary.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");
const SCRATCH_DIRS: string[] = [];

afterAll(() => {
  for (const dir of SCRATCH_DIRS) rmSync(dir, { recursive: true, force: true });
});

describe("build-binary host target detection and native cc fallback", () => {
  test("hostBinaryTarget resolves supported platforms and fails closed on unsupported ones", () => {
    expect(hostBinaryTarget("darwin", "arm64")).toBe("darwin-arm64");
    expect(hostBinaryTarget("linux", "arm64")).toBe("linux-arm64");
    expect(hostBinaryTarget("linux", "x64")).toBe("linux-x64");
    expect(() => hostBinaryTarget("win32", "x64")).toThrow(/Unsupported binary target/);
  });

  test("buildFdPassLib falls back to native cc for the host target when zig is absent from PATH", () => {
    const outDir = mkdtempSync(join(tmpdir(), "belljar-build-bin-"));
    SCRATCH_DIRS.push(outDir);
    const pathWithoutZig = (process.env.PATH ?? "")
      .split(":")
      .filter((d) => d && !existsSync(join(d, "zig")))
      .join(":");
    expect(pathWithoutZig.length).toBeGreaterThan(0);
    const target = hostBinaryTarget();
    const otherTarget: BinaryTarget = target === "linux-x64" ? "darwin-arm64" : "linux-x64";

    // Run in a subprocess whose PATH excludes zig, reproducing a Linux CI runner with only cc.
    const res = spawnSync(
      process.execPath,
      [
        "-e",
        [
          'import { buildFdPassLib } from "./scripts/build-binary.ts";',
          `const lib = buildFdPassLib(${JSON.stringify(target)}, ${JSON.stringify(outDir)}, ${JSON.stringify(REPO_ROOT)});`,
          "console.log(lib);",
          "let crossErr = '';",
          `try { buildFdPassLib(${JSON.stringify(otherTarget)}, ${JSON.stringify(outDir)}, ${JSON.stringify(REPO_ROOT)}); } catch (e) { crossErr = String(e); }`,
          "console.log('CROSS_ERR:' + crossErr);",
        ].join("\n"),
      ],
      {
        cwd: REPO_ROOT,
        encoding: "utf8",
        env: { ...process.env, PATH: pathWithoutZig },
      },
    );
    expect(res.status, res.stderr).toBe(0);
    const lines = res.stdout.trim().split("\n");
    const libPath = lines[0] ?? "";
    expect(existsSync(libPath)).toBe(true);
    expect(lines[1]).toContain("fdpass helper build failed");

    // Verify the cc-built shared library actually loads and passes fds via SCM_RIGHTS.
    const fp = openFdPass(libPath);
    const [a, b] = fp.socketpair();
    try {
      const msg = new TextEncoder().encode("ok");
      expect(fp.send(a, msg)).toBe(2);
      const got = fp.recv(b, 16, 1_000);
      expect(got ? new TextDecoder().decode(got.payload) : "").toBe("ok");
    } finally {
      fp.close(a);
      fp.close(b);
    }
  });
});
