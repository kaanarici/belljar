// SPDX-License-Identifier: Apache-2.0
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { RenderProfile } from "@belljar/contracts";
import {
  type CohortManifestPayload,
  generateManifestSigningKeyPair,
  type SignedCohortManifest,
  sha256File,
  signCohortManifest,
} from "../src/manifest.ts";
import { createMockFirecrackerSpawner } from "../src/mock-vmm.ts";
import { prewarmSandboxAssets } from "../src/prewarm.ts";
import { computeRenderProfileDigest, FirecrackerLeaseProvider } from "../src/provider.ts";
import { GUEST_INIT_PROTOCOL } from "../src/vsock-protocol.ts";

describe("Sandbox asset page-cache prewarm", () => {
  let workDir = "";
  let kernelPath = "";
  let rootfsPath = "";
  let emptyFilePath = "";
  let manifest!: SignedCohortManifest;
  let publicKeyPem = "";
  const chromeDigest = "sha256-prewarm-chrome-159-digest";
  const renderProfile: RenderProfile = {
    mode: "headless-new",
    viewport: { width: 1280, height: 720 },
    locale: "en-US",
  };

  beforeAll(() => {
    workDir = mkdtempSync(join(tmpdir(), "belljar-prewarm-"));
    kernelPath = join(workDir, "vmlinux-6.1.188");
    rootfsPath = join(workDir, "rootfs.ext4");
    emptyFilePath = join(workDir, "empty.bin");
    writeFileSync(kernelPath, Buffer.alloc(96 * 1024, 0x4b));
    writeFileSync(rootfsPath, Buffer.alloc(160 * 1024, 0x52));
    writeFileSync(emptyFilePath, Buffer.alloc(0));

    const kp = generateManifestSigningKeyPair();
    publicKeyPem = kp.publicKeyPem;
    const payload: CohortManifestPayload = {
      version: "1.0",
      cohortId: "belljar-fc-prewarm-cohort",
      hostArch: "x86_64",
      firecrackerVersion: "1.18.0",
      kernelPath,
      kernelSha256: sha256File(kernelPath),
      rootfsPath,
      rootfsSha256: sha256File(rootfsPath),
      chromeDigest,
      chromeVersion: "159.0.8154.58",
      renderProfileDigest: computeRenderProfileDigest(renderProfile),
      guestInitProtocol: GUEST_INIT_PROTOCOL,
      issuedAt: "2026-12-09T00:00:00.000Z",
    };
    manifest = signCohortManifest(payload, kp.privateKeyPem);
  });

  afterAll(() => {
    if (workDir) rmSync(workDir, { recursive: true, force: true });
  });

  test("prewarm-cache.c compiles with -O2 -Wall -Wextra -Werror and prewarmSandboxAssets handles native, JS fallback, bounds, and provider.prewarm()", async () => {
    const prewarmC = resolve(import.meta.dir, "../host/prewarm-cache.c");
    const prewarmSrc = readFileSync(prewarmC, "utf8");
    expect(prewarmSrc).toContain("#ifndef MADV_POPULATE_READ");
    expect(prewarmSrc).toContain("#define MADV_POPULATE_READ 22");
    expect(prewarmSrc).toContain("MADV_WILLNEED");
    expect(prewarmSrc).toContain("MAP_SHARED");

    const compiledBin = join(workDir, "prewarm-cache");
    execFileSync("cc", ["-O2", "-Wall", "-Wextra", "-Werror", prewarmC, "-o", compiledBin], {
      stdio: "pipe",
    });

    // Run native binary via prewarmSandboxAssets
    const nativeRes = await prewarmSandboxAssets([kernelPath, rootfsPath, emptyFilePath, kernelPath], {
      binaryPath: compiledBin,
      concurrency: 2,
      timeoutMs: 10_000,
    });
    expect(nativeRes.timedOut).toBe(false);
    expect(nativeRes.filesWarmed).toBe(3); // deduplicated kernelPath
    expect(nativeRes.bytesRead).toBe(96 * 1024 + 160 * 1024);
    expect(nativeRes.files.map((f) => f.mode)).toContain("empty");
    expect(
      nativeRes.files.some((f) => f.mode === "madv_populate_read" || f.mode === "madv_willneed_stride"),
    ).toBe(true);

    // JS chunked-read fallback when native binary is absent / preferFallback is set
    const fallbackRes = await prewarmSandboxAssets(
      [kernelPath, rootfsPath, join(workDir, "does-not-exist.bin")],
      {
        preferFallback: true,
        concurrency: 2,
        chunkSizeBytes: 64 * 1024,
        timeoutMs: 10_000,
      },
    );
    expect(fallbackRes.timedOut).toBe(false);
    expect(fallbackRes.mode).toBe("js_chunked_read");
    expect(fallbackRes.filesWarmed).toBe(2);
    expect(fallbackRes.bytesRead).toBe(96 * 1024 + 160 * 1024);

    // FirecrackerLeaseProvider.prewarm() + prewarmPageCache option
    const provider = new FirecrackerLeaseProvider({
      manifest,
      manifestPublicKeyPem: publicKeyPem,
      prewarmPageCache: true,
      prewarmOptions: { binaryPath: compiledBin, concurrency: 2 },
      spawnVmm: createMockFirecrackerSpawner({ chromeDigest }),
    });
    try {
      const prewarmRes = await provider.prewarm();
      expect(prewarmRes.filesWarmed).toBe(2);
      expect(prewarmRes.bytesRead).toBe(96 * 1024 + 160 * 1024);
      expect(prewarmRes.timedOut).toBe(false);
    } finally {
      await provider.close();
    }
  });

  test("prewarmSandboxAssets falls back to JS reads only for files that failed native prewarm", async () => {
    const prewarmDir = join(workDir, "partial-prewarm");
    const fileA = join(prewarmDir, "kernel.bin");
    const fileB = join(prewarmDir, "rootfs.bin");
    const fakeBin = join(prewarmDir, "fake-prewarm.sh");
    const logPath = join(prewarmDir, "native-calls.log");
    rmSync(prewarmDir, { recursive: true, force: true });
    mkdirSync(prewarmDir, { recursive: true });
    writeFileSync(fileA, Buffer.alloc(4096, 0x41));
    writeFileSync(fileB, Buffer.alloc(8192, 0x42));
    writeFileSync(
      fakeBin,
      `#!/bin/sh
echo "$1" >> "${logPath}"
if [ "$1" = "${fileA}" ]; then
  printf '{"path":"%s","bytes":4096,"durationMs":0.5,"mode":"madv_willneed_stride"}\n' "$1"
  exit 0
fi
exit 1
`,
      { mode: 0o755 },
    );
    chmodSync(fakeBin, 0o755);

    const result = await prewarmSandboxAssets([fileA, fileB], {
      binaryPath: fakeBin,
      concurrency: 1,
    });

    expect(result.filesWarmed).toBe(2);
    expect(result.bytesRead).toBe(4096 + 8192);
    expect(result.mode).toBe("mixed");
    expect(result.files[0]?.path).toBe(fileA);
    expect(result.files[0]?.mode).toBe("madv_willneed_stride");
    expect(result.files[1]?.path).toBe(fileB);
    expect(result.files[1]?.mode).toBe("js_chunked_read");
  });
});
