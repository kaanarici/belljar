// SPDX-License-Identifier: Apache-2.0
// Runs the built SDK under real Node.js so `capabilities()` matches what a Node host can actually open.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { type SpawnedDaemon, spawnTestDaemon } from "./test-daemon.ts";

const ROOT = resolve(import.meta.dir, "../../..");
const probe = spawnSync("node", ["-p", "process.versions.bun ? 0 : process.versions.node.split('.')[0]"], {
  encoding: "utf8",
});
// Bun images alias `node` to bun; only a real Node.js 24+ exercises the Node path.
const nodeMajor = probe.status === 0 ? Number(probe.stdout.trim()) : 0;

const SCRIPT = `
const { createBrowser } = await import(process.env.SDK_URL);
const out = {};
const local = createBrowser({ warmPoolSize: 0, maxConcurrent: 1 });
try {
  const s = await local.open({ allow: ["*"] });
  const { rawCdp, playwrightMode, liveView } = s.capabilities().features;
  out.local = { transport: s.capabilities().transport, rawCdp, playwrightMode, liveView };
  out.localOpen = await s.openCdpEndpoint().then(() => "opened", (e) => e.message);
  out.localLive = await s.openLiveView().then((v) => v.close().then(() => "opened"), (e) => e.message);
  const script = async (code, options) => {
    const { ok, value, errorCode } = await s.script(code, options);
    return ok ? value : errorCode;
  };
  out.scripts = [
    await script("return (await page.snapshot()).tree.length > 0"),
    await script("return process.env"),
    await script('return this.constructor.constructor("return process")()'),
    await script('return page.goto.constructor.constructor("return process")()'),
    await script('return (await import("node:fs")).readdirSync("/")'),
    await script('return (await import/**/("node:fs")).readdirSync("/")'),
    await script("while (true) {}", { timeoutMs: 100 }),
    await script("await page.sleep(1); while (true) {}", { timeoutMs: 100 }),
  ];
  await s.close();
} finally {
  await local.close();
}
const remote = createBrowser({ endpoint: process.env.DAEMON_URL, apiKey: process.env.API_KEY });
try {
  const s = await remote.open({ allow: ["*"] });
  const { rawCdp, playwrightMode } = s.capabilities().features;
  out.remote = { transport: s.capabilities().transport, rawCdp, playwrightMode };
  await s.close();
} finally {
  await remote.close();
}
console.log(JSON.stringify(out));
`;

describe.skipIf(nodeMajor < 24)("Node.js 24 host (built SDK, real Chrome)", () => {
  const apiKey = "belljar_sk_node_runtime_capabilities_0123456789";
  let workDir = "";
  let daemon: SpawnedDaemon;

  beforeAll(async () => {
    workDir = mkdtempSync(join(tmpdir(), "belljar-node-"));
    execFileSync(process.execPath, [join(ROOT, "scripts/build-sdk.ts")], { cwd: ROOT, stdio: "ignore" });
    daemon = await spawnTestDaemon(apiKey, workDir);
  }, 30_000);

  afterAll(async () => {
    await daemon?.stop();
    rmSync(workDir, { recursive: true, force: true });
  }, 15_000);

  test("local sessions report rawCdp and playwrightMode as needing Bun; remote ones keep them", () => {
    const script = join(workDir, "probe.mjs");
    writeFileSync(script, SCRIPT);
    const run = spawnSync("node", [script], {
      encoding: "utf8",
      timeout: 90_000,
      env: {
        ...process.env,
        SDK_URL: pathToFileURL(join(ROOT, "packages/sdk/dist/index.js")).href,
        DAEMON_URL: daemon.origin,
        API_KEY: apiKey,
      },
    });
    expect(run.status, run.stderr).toBe(0);
    const out = JSON.parse(run.stdout.trim().split("\n").at(-1) ?? "{}");
    const needsBun = { supported: false, reason: "bun_runtime_required" };
    expect(out.local).toEqual({
      transport: "local",
      rawCdp: needsBun,
      playwrightMode: needsBun,
      liveView: { supported: true },
    });
    expect(out.localOpen).toContain("openCdpEndpoint() needs the Bun runtime");
    expect(out.localLive).toBe("opened");
    const refused = "sandbox_violation";
    expect(out.scripts).toEqual([true, ...Array(5).fill(refused), "timeout", "timeout"]);
    expect(out.remote).toEqual({
      transport: "remote",
      rawCdp: { supported: true },
      playwrightMode: { supported: true },
    });
  }, 120_000);
});
