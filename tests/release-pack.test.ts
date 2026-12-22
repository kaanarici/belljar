// SPDX-License-Identifier: Apache-2.0
import { afterAll, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBrowser } from "@belljar/sdk";

const root = join(import.meta.dir, "..");
const work = mkdtempSync(join(tmpdir(), "belljar-release-pack-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

interface DoctorCheck {
  name: string;
  ok: boolean;
  detail: string;
}

let installed = "";
/** The CLI tarball, built and unpacked outside the repo once for the whole file. */
function installPacked(): string {
  if (installed) return installed;
  const out = join(work, "out");
  execFileSync(process.execPath, [join(root, "scripts/pack-release.ts"), "--out", out], {
    cwd: root,
    stdio: ["ignore", "ignore", "inherit"],
  });
  const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const install = join(work, "install");
  mkdirSync(install);
  execFileSync("tar", ["-xzf", join(out, `belljar-cli-${version}.tgz`), "-C", install]);
  installed = join(install, "package");
  return installed;
}

test("the packed CLI tarball installs outside the repo and passes the fd handoff doctor check", () => {
  const pkg = installPacked();
  const cache = join(work, "cache");
  mkdirSync(cache);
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

// Each session runs in a helper the daemon starts from its own command line, which differs per install method.
test("the packed daemon starts its session helper, whichever way it was launched", async () => {
  const pkg = installPacked();
  const link = join(work, "belljar-link");
  symlinkSync(join(pkg, "bin/belljar"), link);
  const apiKey = "belljar_sk_release_pack_0123456789";
  for (const [name, entry] of Object.entries({ bin: join(pkg, "bin/belljar"), link })) {
    // Unix socket paths have a short limit.
    const dir = mkdtempSync(join("/tmp", "bj-pack-"));
    const daemon = Bun.spawn(
      [process.execPath, entry, "daemon", "--port", "0", "--owner-dir", join(dir, "o")],
      {
        cwd: work,
        env: { ...process.env, BELLJAR_DAEMON_API_KEY: apiKey, BELLJAR_HOME: join(dir, "h") },
        stdout: "pipe",
        stderr: "ignore",
      },
    );
    try {
      let out = "";
      for await (const chunk of daemon.stdout) {
        out += new TextDecoder().decode(chunk);
        if (out.includes("\n")) break;
      }
      const browser = createBrowser({ endpoint: JSON.parse(out).url, apiKey });
      const session = await browser.open({ allow: [] });
      expect([name, session.lease.leaseId]).toEqual([name, expect.any(String)]);
      await session.close();
    } finally {
      daemon.kill("SIGTERM");
      await daemon.exited;
      rmSync(dir, { recursive: true, force: true });
    }
  }
}, 60_000);
