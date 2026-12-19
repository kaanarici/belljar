// SPDX-License-Identifier: Apache-2.0
import { afterAll, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const work = mkdtempSync(join(tmpdir(), "belljar-release-pack-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

interface DoctorCheck {
  name: string;
  ok: boolean;
  detail: string;
}

test("the packed CLI tarball installs outside the repo and passes the fd handoff doctor check", () => {
  const out = join(work, "out");
  execFileSync(process.execPath, [join(root, "scripts/pack-release.ts"), "--out", out], {
    cwd: root,
    stdio: ["ignore", "ignore", "inherit"],
  });
  const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const install = join(work, "install");
  const cache = join(work, "cache");
  mkdirSync(install);
  mkdirSync(cache);
  execFileSync("tar", ["-xzf", join(out, `belljar-cli-${version}.tgz`), "-C", install]);
  const pkg = join(install, "package");
  expect(readFileSync(join(pkg, "native/fdpass.c"), "utf8")).toBe(
    readFileSync(join(root, "packages/daemon/native/fdpass.c"), "utf8"),
  );
  const { BELLJAR_FDPASS_LIB: _ignored, ...env } = process.env;
  const doctor = Bun.spawnSync([process.execPath, join(pkg, "bin/belljar"), "doctor", "--json"], {
    cwd: work,
    env: { ...env, TMPDIR: cache, BELLJAR_HOME: join(work, "home") },
    stderr: "inherit",
  });
  const report = JSON.parse(doctor.stdout.toString()) as { checks: DoctorCheck[] };
  const fd = report.checks.find((check) => check.name === "fd_handoff");
  expect(fd).toMatchObject({ ok: true });
  expect(fd?.detail).toContain(join(cache, `belljar-fdpass-${process.getuid?.() ?? 0}`));
}, 60_000);
