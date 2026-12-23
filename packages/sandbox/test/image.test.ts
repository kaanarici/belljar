// SPDX-License-Identifier: Apache-2.0
// What machines are made of: the image and its manifest, the script that builds it, and the guest's own program.
import { expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { GUEST_INIT_PROTOCOL } from "../src/guest.ts";
import { decodeManifestPayload, type SignedCohortManifest, verifyCohortManifest } from "../src/manifest.ts";
import { CHROME_DIGEST, fakeImage } from "./fake-vmm.ts";

test("the image builder writes a manifest that can be verified", () => {
  const image = fakeImage();
  const { kernelPath, rootfsPath } = image.payload;
  const script = (name: string) => resolve(import.meta.dir, "../rootfs", name);
  execFileSync("bash", ["-n", script("build-rootfs.sh")]);
  const dir = mkdtempSync(join(tmpdir(), "belljar-manifest-emit-"));
  try {
    const [out, prefix] = [join(dir, "manifest.json"), join(dir, "key")];
    const options = {
      "firecracker-version": "1.18.0",
      "kernel-path": kernelPath,
      "rootfs-path": rootfsPath,
      "chrome-digest": CHROME_DIGEST,
      "chrome-version": "159.0.8154.58",
      "cpu-template": "T2S",
      "font-count": "184",
      "generate-key-prefix": prefix,
      out,
    };
    const args = Object.entries(options).flatMap(([name, value]) => [`--${name}`, value]);
    execFileSync(process.execPath, [script("emit-manifest.ts"), ...args]);
    const signed: SignedCohortManifest = JSON.parse(readFileSync(out, "utf8"));
    expect(signed.payload).toMatchObject({ cpuTemplate: "T2S", fontCount: 184, kernelPath, rootfsPath });
    expect(statSync(`${prefix}.priv.pem`).mode & 0o777).toBe(0o600);
    const key = readFileSync(`${prefix}.pub.pem`, "utf8");
    const verify = (guestInitProtocol: string) =>
      verifyCohortManifest(signed, key, { guestInitProtocol, areFilesChecked: true });
    expect(verify(GUEST_INIT_PROTOCOL)).toBe(signed.payloadSha256);
    expect(() => verify("belljar-guest-v2")).toThrow("guestInitProtocol mismatch");
    for (const bad of [{ version: "2.0" }, { kernelSha256: "not-hex" }, { fontCount: -1 }, { more: 1 }])
      expect(decodeManifestPayload({ ...signed.payload, ...bad }).ok).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    image.remove();
  }
});

test("build-rootfs.sh tracks each mount individually and refuses rm -rf when any mountpoint stays mounted", () => {
  const rootfsScript = resolve(import.meta.dir, "../rootfs/build-rootfs.sh");
  const scriptText = readFileSync(rootfsScript, "utf8");
  expect(scriptText).toContain("MOUNTED_DEV=1");
  expect(scriptText).toContain("MOUNTED_DEVPTS=1");
  expect(scriptText).toContain("MOUNTED_PROC=1");
  expect(scriptText).toContain("MOUNTED_SYS=1");
  expect(scriptText).toContain("MOUNTED_ROOTFS=0");

  // Extract unmount_one + has_active_mounts_under_workdir + cleanup directly from build-rootfs.sh
  // and execute them against stub mountpoint/umount binaries in an isolated temp directory.
  const startIdx = scriptText.indexOf("MOUNTED_ROOTFS=0");
  const endIdx = scriptText.indexOf("trap cleanup EXIT");
  expect(startIdx).toBeGreaterThan(0);
  expect(endIdx).toBeGreaterThan(startIdx);
  const cleanupSnippet = scriptText.slice(startIdx, endIdx);

  const testDir = mkdtempSync(join(tmpdir(), "belljar-mount-safety-"));
  try {
    const binDir = join(testDir, "bin");
    const workDir = join(testDir, "work");
    const rootfsDir = join(workDir, "rootfs");
    mkdirSync(binDir, { recursive: true });
    mkdirSync(join(rootfsDir, "dev"), { recursive: true });
    mkdirSync(join(rootfsDir, "proc"), { recursive: true });
    const sentinelFile = join(rootfsDir, "dev", "host-sentinel");
    writeFileSync(sentinelFile, "DO_NOT_DELETE_HOST_DEV\n");

    // Stub mountpoint: reports $ROOTFS_DIR/dev as STILL mounted whenever sentinel flag exists.
    const stuckFlag = join(testDir, "dev.mounted");
    writeFileSync(stuckFlag, "1");
    writeFileSync(
      join(binDir, "mountpoint"),
      `#!/usr/bin/env bash
if [[ "$1" == "-q" && "$2" == "${rootfsDir}/dev" && -f "${stuckFlag}" ]]; then
  exit 0
fi
exit 1
`,
    );
    chmodSync(join(binDir, "mountpoint"), 0o755);

    // Stub umount: fails on first test (refusing to unmount stuck dev bind mount).
    writeFileSync(join(binDir, "umount"), "#!/usr/bin/env bash\nexit 1\n");
    chmodSync(join(binDir, "umount"), 0o755);

    const stuckHarness = join(testDir, "test-stuck.sh");
    writeFileSync(
      stuckHarness,
      `#!/usr/bin/env bash
set -euo pipefail
export PATH="${binDir}:$PATH"
WORK_DIR="${workDir}"
ROOTFS_DIR="${rootfsDir}"
${cleanupSnippet}
MOUNTED_DEV=1
cleanup
`,
    );
    const stuckRes = spawnSync("bash", [stuckHarness], { encoding: "utf8" });
    expect(stuckRes.status).not.toBe(0);
    expect(stuckRes.stderr).toContain("Refusing to rm -rf");
    expect(existsSync(sentinelFile)).toBe(true);
    expect(existsSync(workDir)).toBe(true);

    // Now allow umount to clear the stuck flag: partial mount cleanup MUST unmount and remove WORK_DIR.
    writeFileSync(
      join(binDir, "umount"),
      `#!/usr/bin/env bash
rm -f "${stuckFlag}"
exit 0
`,
    );
    chmodSync(join(binDir, "umount"), 0o755);

    const cleanRes = spawnSync("bash", [stuckHarness], { encoding: "utf8" });
    expect(cleanRes.status).toBe(0);
    expect(existsSync(workDir)).toBe(false);
  } finally {
    rmSync(testDir, { recursive: true, force: true });
  }
});

test("KVM C protocol: init-json.h skips whitespace after colon cleanly", () => {
  const guestDir = resolve(import.meta.dir, "../guest");
  const cTestDir = mkdtempSync(join(tmpdir(), "belljar-c-proto-test-"));

  try {
    const harnessSrc = join(cTestDir, "test_harness.c");
    const harnessBin = join(cTestDir, "test_harness");
    writeFileSync(
      harnessSrc,
      `#include <assert.h>
#include <stdbool.h>
#include <stdio.h>
#include <string.h>

#include "init-json.h"

int main(void) {
    /* init-json.h handles optional whitespace after colon (e.g. Python json.dumps). */
    const char *spaced_bind =
        "{\\"type\\": \\"BIND\\", \\"leaseId\\": \\"lease-ws-1\\", \\"generation\\": 7, \\"nonce\\": \\"n-42\\", \\"requireVmgenidReseed\\": true}";
    char lid[64] = {0};
    char nonce[64] = {0};
    long gen = 0;
    bool req_reseed = false;
    assert(extract_json_string(spaced_bind, "leaseId", lid, sizeof(lid)));
    assert(strcmp(lid, "lease-ws-1") == 0);
    assert(extract_json_string(spaced_bind, "nonce", nonce, sizeof(nonce)));
    assert(strcmp(nonce, "n-42") == 0);
    assert(extract_json_int(spaced_bind, "generation", &gen) && gen == 7);
    assert(extract_json_bool(spaced_bind, "requireVmgenidReseed", &req_reseed) && req_reseed == true);

    /* Top-level chrome* launch keys must extract cleanly even when nested renderProfile precedes them. */
    const char *persona_bind =
        "{\\"type\\":\\"BIND\\",\\"renderProfile\\":{\\"mode\\":\\"headless-new\\",\\"windowPosition\\":{\\"x\\":64,\\"y\\":48},\\"locale\\":\\"de-DE\\",\\"timeZone\\":\\"Europe/Berlin\\"},\\"userAgent\\":\\"Mozilla/5.0 Chrome/159.0.0.0\\",\\"chromeScreenInfo\\":\\"{1920x1080 workAreaLeft=0 workAreaTop=27 workAreaRight=0 workAreaBottom=0}\\",\\"chromeWindowSize\\":\\"1440,900\\",\\"chromeWindowPosition\\":\\"64,48\\",\\"chromeLocale\\":\\"de-DE\\",\\"chromeAcceptLanguages\\":\\"de-DE,de,en-US,en\\",\\"chromeTimeZone\\":\\"Europe/Berlin\\"}";
    char ua[128] = {0};
    char scr[128] = {0};
    char wsize[32] = {0};
    char wpos[32] = {0};
    char loc[32] = {0};
    char alang[64] = {0};
    char tz[64] = {0};
    assert(extract_json_string(persona_bind, "userAgent", ua, sizeof(ua)));
    assert(strcmp(ua, "Mozilla/5.0 Chrome/159.0.0.0") == 0);
    assert(extract_json_string(persona_bind, "chromeScreenInfo", scr, sizeof(scr)));
    assert(strcmp(scr, "{1920x1080 workAreaLeft=0 workAreaTop=27 workAreaRight=0 workAreaBottom=0}") == 0);
    assert(extract_json_string(persona_bind, "chromeWindowSize", wsize, sizeof(wsize)));
    assert(strcmp(wsize, "1440,900") == 0);
    assert(extract_json_string(persona_bind, "chromeWindowPosition", wpos, sizeof(wpos)));
    assert(strcmp(wpos, "64,48") == 0);
    assert(extract_json_string(persona_bind, "chromeLocale", loc, sizeof(loc)));
    assert(strcmp(loc, "de-DE") == 0);
    assert(extract_json_string(persona_bind, "chromeAcceptLanguages", alang, sizeof(alang)));
    assert(strcmp(alang, "de-DE,de,en-US,en") == 0);
    assert(extract_json_string(persona_bind, "chromeTimeZone", tz, sizeof(tz)));
    assert(strcmp(tz, "Europe/Berlin") == 0);

    /* Top-level disablePdfViewer extracts even after a nested renderProfile.enablePdfViewer. */
    const char *pdf_bind =
        "{\\"type\\":\\"BIND\\",\\"renderProfile\\":{\\"mode\\":\\"headless-new\\",\\"enablePdfViewer\\":false},\\"disablePdfViewer\\":true}";
    bool disable_pdf = false;
    assert(extract_json_bool(pdf_bind, "disablePdfViewer", &disable_pdf) && disable_pdf == true);
    bool absent_pdf = false;
    assert(!extract_json_bool(persona_bind, "disablePdfViewer", &absent_pdf) && absent_pdf == false);

    printf("C_PROTOCOL_TESTS_OK\\n");
    return 0;
}
`,
    );

    execFileSync(
      "cc",
      ["-O2", "-Wall", "-Wextra", "-Werror", `-I${guestDir}`, harnessSrc, "-o", harnessBin],
      { stdio: "pipe" },
    );
    const out = execFileSync(harnessBin, [], { encoding: "utf8" });
    expect(out.trim()).toBe("C_PROTOCOL_TESTS_OK");
  } finally {
    rmSync(cTestDir, { recursive: true, force: true });
  }
});

test("the guest starts Chrome with the switches and the preferences the host counts on", () => {
  const initSrc = readFileSync(resolve(import.meta.dir, "../guest/init.c"), "utf8");
  const rootfsSrc = readFileSync(resolve(import.meta.dir, "../rootfs/build-rootfs.sh"), "utf8");
  for (const requiredFlag of [
    "--disable-blink-features=AutomationControlled",
    "--disable-infobars",
    "--user-agent=",
    "--window-size=1440,900",
    "chromeScreenInfo",
    "chromeWindowSize",
    "chromeWindowPosition",
    "chromeLocale",
    "chromeAcceptLanguages",
    "chromeTimeZone",
    "accept_languages",
    "disablePdfViewer",
    "prewarmed->disable_pdf_viewer != requested->disable_pdf_viewer",
    '\\"plugins\\":{\\"always_open_pdf_externally\\":true}',
    "--webrtc-ip-handling-policy=disable_non_proxied_udp",
    "/tmp/belljar-profile/Default/Preferences",
    "ip_handling_policy",
    "--no-first-run",
    "--disable-features=HttpsUpgrades,HttpsFirstBalancedMode,WebPaymentsJustInTimePaymentApp",
    "--disable-features=DnsOverHttps,HttpsUpgrades,HttpsFirstBalancedMode,WebPaymentsJustInTimePaymentApp",
    '\\"net\\":{\\"network_prediction_options\\":2}',
    '\\"profile\\":{\\"default_content_setting_values\\":{\\"webid_api\\":2}}',
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-sync",
    "--metrics-recording-only",
    "BELLJAR_GPU_LAVAPIPE",
    "--use-gl=angle",
    "--use-angle=vulkan",
    "--enable-features=Vulkan",
    "--ignore-gpu-blocklist",
    "BELLJAR_XVFB",
    "/usr/bin/Xvfb",
    '"-noreset"',
    "#define CHROME_READY_TIMEOUT_MS 15000",
    "setup_webrtc_preferences",
    "webrtc_prefs_mkdir_failed",
    "webrtc_prefs_open_failed",
    "webrtc_prefs_write_failed",
    "webrtc_prefs_fsync_failed",
    "webrtc_prefs_close_failed",
    "webrtc_prefs_chown_failed",
    "configure_xvfb_workarea",
    "/usr/bin/xprop",
    "_NET_SUPPORTED",
    "_NET_WORKAREA",
    "0,27,1440,873",
  ]) {
    expect(initSrc).toContain(requiredFlag);
  }
  expect(rootfsSrc).toContain("x11-utils");
});

test("init.c passes -noreset to Xvfb and reaps zombies without blocking", () => {
  const initSrc = readFileSync(resolve(import.meta.dir, "../guest/init.c"), "utf8");
  const xvfbSectionStart = initSrc.indexOf("start_guest_xvfb");
  const xvfbSectionEnd = initSrc.indexOf("bring_up_loopback");
  expect(xvfbSectionStart).toBeGreaterThan(0);
  expect(xvfbSectionEnd).toBeGreaterThan(xvfbSectionStart);
  const xvfbFn = initSrc.slice(xvfbSectionStart, xvfbSectionEnd);
  expect(xvfbFn).toContain('"/usr/bin/Xvfb"');
  expect(xvfbFn).toContain('"-noreset"');

  // Egress pump must not close idle WebSockets/SSE after 30s, and PID 1 must reap zombies non-blockingly.
  const proxySrc = readFileSync(resolve(import.meta.dir, "../guest/init-proxy.h"), "utf8");
  expect(initSrc).toContain("belljar_run_egress_proxy_loop");
  expect(proxySrc).toContain("poll(pfds, nfds, -1)");
  expect(proxySrc).not.toContain("30000");
  expect(initSrc).toContain("waitpid(-1, NULL, WNOHANG)");
});
