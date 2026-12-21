// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildChromeArgs } from "../src/chrome.ts";
import {
  buildEngineSlotInfo,
  ChromeArgRejectedError,
  type ChromeBinaryInfo,
  ChromeBinaryProbeError,
  LocalLeaseProvider,
  resolvePersona,
  reverifyEngineBinaryDigest,
  validateEngineSlotConfig,
  verifyEngineBinaryDigest,
} from "../src/index.ts";

const HEX = "ab".repeat(32);
const stock: ChromeBinaryInfo = {
  executablePath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  version: "136.0.7103.114",
  major: 136,
  digest: `sha256:${HEX}`,
  productName: "Google Chrome",
};
const patched: ChromeBinaryInfo = {
  executablePath: "/opt/patched/chrome",
  version: "136.0.7103.0",
  major: 136,
  digest: `sha256:${"cd".repeat(32)}`,
  productName: "Chromium",
};

describe("validateEngineSlotConfig", () => {
  test("accepts empty and well-formed slots", () => {
    expect(() => validateEngineSlotConfig()).not.toThrow();
    expect(() =>
      validateEngineSlotConfig({
        label: "patched-chromium-136",
        expectedDigest: `sha256:${HEX.toUpperCase()}`,
        extraArgs: ["--enable-features=Foo", "--force-color-profile=srgb"],
      }),
    ).not.toThrow();
  });

  test("rejects invalid labels", () => {
    for (const label of ["", "-leading", "has space", "a/b", "x".repeat(65)]) {
      expect(() => validateEngineSlotConfig({ label })).toThrow(/Invalid engine slot label/);
    }
  });

  test("rejects malformed digests", () => {
    for (const expectedDigest of [HEX, "sha256:abc", `sha512:${HEX}`, `sha256:${"zz".repeat(32)}`]) {
      expect(() => validateEngineSlotConfig({ expectedDigest })).toThrow(/expectedDigest/);
    }
  });

  test("rejects reserved switches and security-weakening disable-features smuggling", () => {
    const forbidden = [
      "--no-sandbox",
      "--load-extension=/tmp/x",
      "-NO-SANDBOX",
      "--disable-blink-features=Foo",
      "--user-agent=Fake",
      "--lang=fr-FR",
      "--window-size=800,600",
      "--screen-info={1920x1080}",
      "--profile-directory=Other",
      "--js-flags=--expose-gc",
      "--allow-file-access-from-files",
      "--allow-running-insecure-content",
      "--allow-insecure-localhost",
      "--unsafely-treat-insecure-origin-as-secure=http://evil.test",
      "--ignore-urlfetcher-cert-requests",
      "--load-component-extension=/tmp/ext",
      "--disable-site-isolation-for-policy",
      "--ignore-ssl-errors",
      "--disable-features",
      "--disable-features=SitePerProcess",
      "--DISABLE-FEATURES=Foo,IsolateOrigins",
      "-disable-features=BlockInsecurePrivateNetworkRequests",
      "--disable-features=WebRtcHideLocalIpsWithMdns",
    ];
    for (const arg of forbidden) {
      expect(() => validateEngineSlotConfig({ extraArgs: [arg] })).toThrow(ChromeArgRejectedError);
    }
  });

  test("merges mixed-case and single-dash disable-features without clobbering safe defaults", () => {
    const args = buildChromeArgs(
      {
        renderProfile: { mode: "headless-new" },
        proxyPort: 9999,
        extraArgs: ["--DISABLE-FEATURES=CustomAlpha", "-disable-features=CustomBeta"],
      },
      "/tmp/belljar-test-profile",
    );
    const disableArgs = args.filter((a) => /^--?disable-features/i.test(a));
    expect(disableArgs).toHaveLength(1);
    expect(disableArgs[0]).toContain("Translate");
    expect(disableArgs[0]).toContain("CustomAlpha");
    expect(disableArgs[0]).toContain("CustomBeta");
  });
});

describe("verifyEngineBinaryDigest & pre-launch TOCTOU re-verification", () => {
  test("passes without a pin and on a case-insensitive match", () => {
    expect(() => verifyEngineBinaryDigest(stock)).not.toThrow();
    expect(() => verifyEngineBinaryDigest(stock, `SHA256:${HEX.toUpperCase()}`)).not.toThrow();
  });

  test("throws chrome_digest_mismatch on mismatch", () => {
    let caught: unknown;
    try {
      verifyEngineBinaryDigest(stock, `sha256:${"00".repeat(32)}`);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ChromeBinaryProbeError);
    expect((caught as ChromeBinaryProbeError).reason).toBe("chrome_digest_mismatch");
  });

  test("reverifyEngineBinaryDigest fails closed when binary changes on disk after startup", () => {
    const dir = mkdtempSync(join(tmpdir(), "belljar-digest-toctou-"));
    try {
      const bin = join(dir, "fake-chrome");
      writeFileSync(bin, "original-chrome-bytes");
      const pin = `sha256:${createHash("sha256").update("original-chrome-bytes").digest("hex")}`;
      expect(() => reverifyEngineBinaryDigest(bin, pin)).not.toThrow();

      // Simulate on-disk binary replacement before launch
      writeFileSync(bin, "tampered-chrome-bytes");
      let caught: unknown;
      try {
        reverifyEngineBinaryDigest(bin, pin);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ChromeBinaryProbeError);
      expect((caught as ChromeBinaryProbeError).reason).toBe("chrome_digest_mismatch");

      // Missing binary fails closed with chrome_missing
      rmSync(bin);
      caught = undefined;
      try {
        reverifyEngineBinaryDigest(bin, pin);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ChromeBinaryProbeError);
      expect((caught as ChromeBinaryProbeError).reason).toBe("chrome_missing");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("buildEngineSlotInfo & LocalLeaseProvider.getCapacity().engine", () => {
  test("stock Google Chrome without a slot is stock_chrome", () => {
    expect(buildEngineSlotInfo(stock)).toEqual({
      kind: "stock_chrome",
      productName: "Google Chrome",
      version: stock.version,
      major: 136,
      digest: stock.digest,
    });
    expect(buildEngineSlotInfo(stock, { executablePath: stock.executablePath }).kind).toBe("stock_chrome");
    expect(buildEngineSlotInfo({ ...stock, productName: "Google Chrome for Testing" }).kind).toBe(
      "stock_chrome",
    );
  });

  test("non-Google products, labels, capabilities and custom paths are custom_chromium", () => {
    expect(buildEngineSlotInfo(patched).kind).toBe("custom_chromium");
    expect(buildEngineSlotInfo({ ...stock, productName: undefined }).productName).toBe("Chrome");
    expect(buildEngineSlotInfo({ ...stock, productName: undefined }).kind).toBe("custom_chromium");
    expect(buildEngineSlotInfo(stock, { executablePath: "/opt/patched/chrome" }).kind).toBe(
      "custom_chromium",
    );
    const labeled = buildEngineSlotInfo(stock, {
      label: "patched-v1",
      capabilities: { nativeCrossOsPersona: true },
    });
    expect(labeled).toMatchObject({
      kind: "custom_chromium",
      label: "patched-v1",
      capabilities: { nativeCrossOsPersona: true },
    });
    expect(buildEngineSlotInfo(stock, { capabilities: { nativeCrossOsPersona: true } }).kind).toBe(
      "custom_chromium",
    );
  });

  test("LocalLeaseProvider.getCapacity() directly emits engine without daemon bolt-on", async () => {
    const provider = new LocalLeaseProvider({
      warmPoolSize: 0,
      maxConcurrent: 1,
      engineSlot: { label: "direct-cap-slot" },
    });
    try {
      const cap = provider.getCapacity("node-direct", "boot-direct");
      expect(cap.engine).toEqual(provider.engineSlotInfo);
      expect(cap.engine?.label).toBe("direct-cap-slot");
    } finally {
      await provider.close();
    }
  });
});

describe("resolvePersona nativeCrossOsPersona", () => {
  const crossOs = { hostPlatform: "darwin" as const, hostArch: "arm64" };
  const crossOsWarning = (warnings: readonly string[]) =>
    warnings.some((w) => w.includes("Cross-OS persona"));

  test("stock engine keeps the cross-OS WorkerNavigator/WebGL warning", () => {
    const persona = resolvePersona("windows-desktop", crossOs);
    expect(persona.coherence.hostOsMatched).toBe(false);
    expect(persona.coherence.workerPlatformCoherent).toBe(false);
    expect(crossOsWarning(persona.coherence.warnings)).toBe(true);
    const explicitFalse = resolvePersona("windows-desktop", { ...crossOs, nativeCrossOsPersona: false });
    expect(explicitFalse.coherence).toEqual(persona.coherence);
  });

  test("native cross-OS engine reports worker coherence and drops the warning", () => {
    const persona = resolvePersona("windows-desktop", { ...crossOs, nativeCrossOsPersona: true });
    expect(persona.coherence.hostOsMatched).toBe(false);
    expect(persona.coherence.workerPlatformCoherent).toBe(true);
    expect(crossOsWarning(persona.coherence.warnings)).toBe(false);
    expect(persona.renderProfile.platform?.os).toBe("windows");
  });
});
