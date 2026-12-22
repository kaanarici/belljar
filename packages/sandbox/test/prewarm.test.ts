// SPDX-License-Identifier: Apache-2.0
// Reading images into memory before the first machine needs them.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { FirecrackerLeaseProvider, prewarmSandboxAssets } from "../src/index.ts";
import { fakeFirecracker, fakeImage } from "./fake-vmm.ts";

let dir = "";
const file = (name: string, bytes: number) => {
  const path = join(dir, name);
  writeFileSync(path, Buffer.alloc(bytes, 1));
  return path;
};
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "belljar-prewarm-"));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const missing = "/does/not/exist";

test("files are read once each, here or by the helper, and those that are not there are left out", async () => {
  const [kernel, disk, empty] = [file("kernel", 96 * 1024), file("disk", 9 * 1024 * 1024), file("empty", 0)];
  const paths = [kernel, disk, empty, kernel, missing];
  const source = resolve(import.meta.dir, "../host/prewarm-cache.c");
  const helper = join(dir, "prewarm-cache");
  execFileSync("cc", ["-O2", "-Wall", "-Wextra", "-Werror", source, "-o", helper]);
  for (const [binaryPath, mode] of [
    [missing, /^js_chunked_read$/],
    [helper, /^(?:madv_populate_read|madv_willneed_stride|empty)$/],
  ] as const) {
    const read = await prewarmSandboxAssets(paths, { binaryPath });
    expect(read.map(({ path, bytes }) => [path, bytes])).toEqual([
      [kernel, 96 * 1024],
      [disk, 9 * 1024 * 1024],
      [empty, 0],
    ]);
    for (const one of read) expect(one.mode).toMatch(mode);
  }
  expect(await prewarmSandboxAssets([missing])).toEqual([]);
});

test("a helper that fails is done without, and time that runs out is no error", async () => {
  const kernel = file("kernel", 4096);
  const broken = join(dir, "broken.sh");
  writeFileSync(broken, "#!/bin/sh\nexit 1\n");
  chmodSync(broken, 0o755);
  expect(await prewarmSandboxAssets([kernel], { binaryPath: broken })).toMatchObject([{ bytes: 4096 }]);
  writeFileSync(broken, "#!/bin/sh\nexec sleep 30\n");
  const startedAt = performance.now();
  expect(await prewarmSandboxAssets([kernel], { binaryPath: broken, timeoutMs: 200 })).toEqual([]);
  expect(performance.now() - startedAt).toBeLessThan(2_000);
});

test("a provider reads its image before it starts the first machine", async () => {
  const image = fakeImage();
  const { spawnVmm, vms } = fakeFirecracker();
  const options = { ...image, spawnVmm, bootStrategy: "warm_vm_pool", warmVmPoolSize: 1 } as const;
  await using provider = new FirecrackerLeaseProvider({ ...options, prewarmPageCache: true });
  const warming = provider.warmup();
  expect(vms).toEqual([]);
  expect((await provider.prewarm()).map(({ bytes }) => bytes)).toEqual([1_024, 1_024]);
  await warming;
  expect(vms).toHaveLength(1);
  image.remove();
});
