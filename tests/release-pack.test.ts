// SPDX-License-Identifier: Apache-2.0
// The CLI as a customer gets it: unpacked outside the repo, with nothing to install or compile.
import { afterAll, expect, test } from "bun:test";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ask, until } from "../packages/daemon/test/harness.ts";

const root = join(import.meta.dir, "..");
const work = mkdtempSync(join(tmpdir(), "belljar-release-pack-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

test("the packed CLI is healthy and runs sessions in processes of their own", async () => {
  const out = join(work, "out");
  execFileSync(process.execPath, [join(root, "scripts/pack-release.ts"), "--out", out], {
    cwd: root,
    stdio: ["ignore", "ignore", "inherit"],
  });
  const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const [install, home, owners] = ["install", "home", "owners"].map((name) => join(work, name)) as [
    string,
    string,
    string,
  ];
  mkdirSync(install);
  execFileSync("tar", ["-xzf", join(out, `belljar-cli-${version}.tgz`), "-C", install]);
  const belljar = join(install, "package/bin/belljar");
  const [key, locator] = ["belljar_sk_packed_0123456789", join(work, "locator.json")];
  const env = { ...process.env, BELLJAR_HOME: home, BELLJAR_DAEMON_API_KEY: key };
  const doctor = Bun.spawnSync([process.execPath, belljar, "doctor", "--json"], {
    cwd: work,
    env,
    stderr: "inherit",
  });
  expect(JSON.parse(doctor.stdout.toString())).toMatchObject({ ok: true });

  const flags = ["--port=0", `--owner-dir=${owners}`, `--locator-file=${locator}`];
  const daemon = spawn(process.execPath, [belljar, "daemon", ...flags], { cwd: work, env, stdio: "ignore" });
  try {
    await until(() => readdirSync(work).includes("locator.json"), 10_000);
    const { url } = JSON.parse(readFileSync(locator, "utf8"));
    const { status } = await ask(`${url}/v1/leases?waitMs=20000`, "POST", {
      token: key,
      headers: { "idempotency-key": "one" },
      body: { ttlMs: 30_000 },
    });
    expect([201, 202]).toContain(status);
    expect(readdirSync(owners).filter((name) => /^[0-9a-f]{16}\.json$/.test(name))).toHaveLength(1);
  } finally {
    const isGone = once(daemon, "exit");
    daemon.kill("SIGTERM");
    await isGone;
  }
}, 90_000);
