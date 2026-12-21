// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import { isAuditEventType } from "../src/audit.ts";
import { WEBHOOK_EVENTS } from "../src/control-store-types.ts";
import { decodeCreateLease } from "../src/index.ts";
import {
  buildStickyProfileFingerprint,
  isValidEngineDigest,
  isValidEngineLabel,
  parseEngineMajor,
  redactChallengeText,
  redactChallengeUrl,
  resolveStickyProfileOptions,
  sanitizeChallengeSolverName,
  validateStickyProfileFingerprint,
} from "../src/stealth.ts";

describe("@belljar/contracts/stealth (Phase 2C)", () => {
  test("validates engine labels, digests, engineMajor parsing, and decodes engineLabel on CreateLease", () => {
    expect(isValidEngineLabel("patched-chromium-136")).toBe(true);
    expect(isValidEngineLabel("chrome.canary_1")).toBe(true);
    expect(isValidEngineLabel("")).toBe(false);
    expect(isValidEngineLabel("-bad")).toBe(false);
    expect(isValidEngineLabel("has space")).toBe(false);
    expect(isValidEngineLabel("a".repeat(65))).toBe(false);

    expect(isValidEngineDigest(`sha256:${"ab".repeat(32)}`)).toBe(true);
    expect(isValidEngineDigest("sha256:abc")).toBe(false);

    expect(parseEngineMajor("136.0.7103.114")).toBe(136);
    expect(parseEngineMajor("Chrome/159.0.8154.59")).toBe(159);
    expect(parseEngineMajor("HeadlessChrome/138.0.0.0")).toBe(138);
    expect(parseEngineMajor("142")).toBe(142);
    expect(parseEngineMajor("not-a-version")).toBeUndefined();

    const ok = decodeCreateLease({ ttlMs: 30_000, engineLabel: "patched-chromium-136" });
    expect(ok.ok && ok.value.engineLabel).toBe("patched-chromium-136");
    expect(decodeCreateLease({ ttlMs: 30_000, engineLabel: "../bad" })).toEqual({
      ok: false,
      reason: "invalid_engineLabel",
    });
  });

  test("strictly validates sticky profile fingerprints (shared bounds, BCP-47, IANA TZ, fail-closed)", () => {
    const fp = buildStickyProfileFingerprint({
      persona: {
        id: "macos-us-ny-1",
        preset: "macos-desktop",
        geo: "US-NY",
        renderProfile: {
          mode: "headless-new",
          viewport: { width: 1440, height: 900, deviceScaleFactor: 2 },
          locale: "en-US",
          acceptLanguage: "en-US,en;q=0.9",
          timeZone: "America/New_York",
          hardwareConcurrency: 8,
          platform: {
            os: "macos",
            navigatorPlatform: "MacIntel",
            uaPlatform: "macOS",
            platformVersion: "15.0.0",
            architecture: "arm",
            bitness: "64",
            model: "",
            mobile: false,
          },
        },
        coherence: {
          hostOsMatched: true,
          expectedGpuClass: "Apple",
          expectedDeviceMemoryGb: 8,
          workerPlatformCoherent: true,
          warnings: [],
        },
      },
      renderProfile: {
        mode: "headless-new",
        viewport: { width: 1440, height: 900, deviceScaleFactor: 2 },
        locale: "en-US",
        acceptLanguage: "en-US,en;q=0.9",
        timeZone: "America/New_York",
        hardwareConcurrency: 8,
        platform: {
          os: "macos",
          navigatorPlatform: "MacIntel",
          uaPlatform: "macOS",
          platformVersion: "15.0.0",
          architecture: "arm",
          bitness: "64",
          model: "",
          mobile: false,
        },
      },
      humanize: { speed: 10, seed: 42 },
      engineMajor: 159,
      nowMs: 1_700_000_000_000,
    });
    // buildStickyProfileFingerprint clamps speed instead of dropping humanize
    expect(fp.humanize).toEqual({ speed: 4, seed: 42 });
    expect(validateStickyProfileFingerprint(fp)).toEqual(fp);

    // Invalid renderProfile throws explicitly rather than silently collapsing to { mode }
    expect(() =>
      buildStickyProfileFingerprint({
        renderProfile: { mode: "headless-new", locale: "not a valid locale!" },
      }),
    ).toThrow(RangeError);

    // Malformed / polluting / invalid locale & TZ / malformed optional fields all fail closed (null)
    const badInputs: unknown[] = [
      { version: 2, renderProfile: { mode: "headless-new" }, capturedAtMs: 1 },
      { version: 1, renderProfile: { mode: "headless-new", hardwareConcurrency: 999 }, capturedAtMs: 1 },
      { version: 1, renderProfile: { mode: "headless-new", locale: "en US" }, capturedAtMs: 1 },
      { version: 1, renderProfile: { mode: "headless-new", timeZone: "Mars/Olympus" }, capturedAtMs: 1 },
      { version: 1, renderProfile: { mode: "headless-new", mobile: "yes" }, capturedAtMs: 1 },
      {
        version: 1,
        renderProfile: { mode: "headless-new", screen: { width: 1440, height: 900, colorDepth: "bad" } },
        capturedAtMs: 1,
      },
      {
        version: 1,
        renderProfile: { mode: "headless-new", viewport: { width: 8000, height: 900 } },
        capturedAtMs: 1,
      },
      { version: 1, renderProfile: { mode: "headless-new" }, humanize: { pointer: "yes" }, capturedAtMs: 1 },
      JSON.parse('{"version":1,"renderProfile":{"mode":"headless-new"},"capturedAtMs":1,"__proto__":{}}'),
    ];
    for (const bad of badInputs) {
      expect(validateStickyProfileFingerprint(bad)).toBeNull();
    }

    // Restores sticky renderProfile + honest cross-OS coherence and engine-major drift warnings
    const crossOsStock = resolveStickyProfileOptions(fp, {
      supportedModes: ["headless-new"],
      hostPlatform: "linux",
      nativeCrossOsPersona: false,
      currentEngineMajor: 160,
    });
    expect(crossOsStock.applied).toBe(true);
    expect(crossOsStock.stickyPersona?.coherence.hostOsMatched).toBe(false);
    expect(crossOsStock.stickyPersona?.coherence.workerPlatformCoherent).toBe(false);
    expect(
      crossOsStock.stickyPersona?.coherence.warnings.some((w) => w.includes("differs from host OS")),
    ).toBe(true);
    expect(crossOsStock.stickyPersona?.coherence.warnings.some((w) => w.includes("Chrome major 159"))).toBe(
      true,
    );

    const crossOsNative = resolveStickyProfileOptions(fp, {
      supportedModes: ["headless-new"],
      hostPlatform: "linux",
      nativeCrossOsPersona: true,
      currentEngineMajor: 159,
    });
    expect(crossOsNative.stickyPersona?.coherence.hostOsMatched).toBe(false);
    expect(crossOsNative.stickyPersona?.coherence.workerPlatformCoherent).toBe(true);
    expect(crossOsNative.stickyPersona?.coherence.warnings).toEqual([]);

    // Explicit locale override drops stale acceptLanguage and resets stale persona id/geo
    const overlaid = resolveStickyProfileOptions(fp, {
      renderProfile: { mode: "xvfb", locale: "de-DE" },
      supportedModes: ["headless-new"],
      fallbackMode: "headless-new",
    });
    expect(overlaid.applied).toBe(true);
    expect(overlaid.renderProfile?.mode).toBe("headless-new");
    expect(overlaid.renderProfile?.locale).toBe("de-DE");
    expect(overlaid.renderProfile?.acceptLanguage).toBeUndefined();
    expect(overlaid.renderProfile?.timeZone).toBe("America/New_York");
    expect(overlaid.stickyPersona?.id).toBe("sticky-profile-overridden");

    // Explicit persona OR stealthDisabled skips sticky fingerprint
    expect(resolveStickyProfileOptions(fp, { persona: "linux-desktop" }).applied).toBe(false);
    expect(resolveStickyProfileOptions(fp, { stealthDisabled: true }).applied).toBe(false);
  });

  test("redacts challenge URLs/secrets/text and keeps un-emitted challenge events out of daemon enums", () => {
    expect(redactChallengeUrl("https://user:secret@site.example:8443/login?token=abc#frag")).toBe(
      "https://site.example:8443/login",
    );
    expect(
      redactChallengeUrl("https://site.example/reset/eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig123456?x=1"),
    ).toBe("https://site.example/reset/[redacted]");
    expect(redactChallengeUrl("https://site.example/magic/a1b2c3d4e5f60718293a4b5c6d7e")).toBe(
      "https://site.example/magic/[redacted]",
    );
    expect(redactChallengeUrl("about:blank")).toBe("about:blank");
    expect(redactChallengeUrl("chrome-extension://abc/page.html?x=1")).toBe("chrome-extension:");
    expect(redactChallengeUrl("not-a-url")).toBe("");

    const scrubbed = redactChallengeText(
      "fetch failed for https://u:p@api.example/v1/solve?api_key=sk_live_secret#top",
    );
    expect(scrubbed).toContain("https://api.example/v1/solve");
    expect(scrubbed).not.toContain("sk_live_secret");
    expect(scrubbed).not.toContain("u:p@");
    expect(redactChallengeText("x".repeat(400)).length).toBe(256);
    expect(sanitizeChallengeSolverName("a".repeat(200)).length).toBe(128);

    // Challenge handling currently runs client-side in SDK; daemon audit/webhook lists must not advertise un-emitted events.
    for (const ev of [
      "challenge.detected",
      "challenge.solved",
      "challenge.failed",
      "challenge.handoff_required",
    ] as const) {
      expect(isAuditEventType(ev)).toBe(false);
      expect((WEBHOOK_EVENTS as readonly string[]).includes(ev)).toBe(false);
    }
  });
});
