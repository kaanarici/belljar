// SPDX-License-Identifier: Apache-2.0
// The CLI as a customer gets it: unpacked outside the repo, with nothing to install or compile.
import { afterAll, expect, test } from "bun:test";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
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
  const [install, home] = [join(work, "install"), join(work, "home")];
  mkdirSync(install);
  execFileSync("tar", ["-xzf", join(out, `belljar-cli-${version}.tgz`), "-C", install]);
  const belljar = join(install, "package/bin/belljar");
  const key = "belljar_sk_packed_0123456789";
  const env = { ...process.env, BELLJAR_HOME: home, BELLJAR_DAEMON_API_KEY: key };
  const doctor = Bun.spawnSync([process.execPath, belljar, "doctor", "--json"], {
    cwd: work,
    env,
    stderr: "inherit",
  });
  expect(JSON.parse(doctor.stdout.toString())).toMatchObject({ ok: true });

  // It starts the process of a session from its own command line, which differs with how it was installed.
  const link = join(work, "belljar-link");
  symlinkSync(belljar, link);
  for (const [name, program] of Object.entries({ bin: belljar, link })) {
    const [owners, locator] = [join(work, `${name}-owners`), `${name}.json`];
    const flags = ["--port=0", `--owner-dir=${owners}`, `--locator-file=${join(work, locator)}`];
    const daemon = spawn(process.execPath, [program, "daemon", ...flags], {
      cwd: work,
      env,
      stdio: "ignore",
    });
    try {
      await until(() => readdirSync(work).includes(locator), 10_000);
      const { url } = JSON.parse(readFileSync(join(work, locator), "utf8"));
      const { status } = await ask(`${url}/v1/leases?waitMs=20000`, "POST", {
        token: key,
        headers: { "idempotency-key": "one" },
        body: { ttlMs: 30_000 },
      });
      expect([201, 202], name).toContain(status);
      expect(readdirSync(owners).filter((file) => /^[0-9a-f]{16}\.json$/.test(file))).toHaveLength(1);
    } finally {
      const isGone = once(daemon, "exit");
      daemon.kill("SIGTERM");
      await isGone;
    }
  }
}, 90_000);
