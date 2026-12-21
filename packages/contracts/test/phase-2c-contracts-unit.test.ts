// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import { isAuditEventType } from "../src/audit.ts";
import { WEBHOOK_EVENTS } from "../src/control-store-types.ts";
import { decodeCreateLease } from "../src/index.ts";
import {
  buildStickyProfileFingerprint,
  isValidEngineLabel,
  redactChallengeUrl,
  resolveStickyProfileOptions,
  validateStickyProfileFingerprint,
} from "../src/stealth.ts";

describe("@belljar/contracts/stealth (Phase 2C)", () => {
  test("validates engine labels and decodes engineLabel on CreateLease", () => {
    expect(isValidEngineLabel("patched-chromium-136")).toBe(true);
    expect(isValidEngineLabel("chrome.canary_1")).toBe(true);
    expect(isValidEngineLabel("")).toBe(false);
    expect(isValidEngineLabel("-bad")).toBe(false);
    expect(isValidEngineLabel("has space")).toBe(false);
    expect(isValidEngineLabel("a".repeat(65))).toBe(false);

    const ok = decodeCreateLease({ ttlMs: 30_000, engineLabel: "patched-chromium-136" });
    expect(ok.ok && ok.value.engineLabel).toBe("patched-chromium-136");
    expect(decodeCreateLease({ ttlMs: 30_000, engineLabel: "../bad" })).toEqual({
      ok: false,
      reason: "invalid_engineLabel",
    });
  });

  test("builds, validates, and resolves sticky profile fingerprints with explicit override precedence", () => {
    const fp = buildStickyProfileFingerprint({
      persona: {
        id: "macos-us-ny-1",
        preset: "macos-desktop",
        geo: "US-NY",
        renderProfile: {
          mode: "headless-new",
          viewport: { width: 1440, height: 900, deviceScaleFactor: 2 },
          locale: "en-US",
          timeZone: "America/New_York",
          hardwareConcurrency: 8,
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
        timeZone: "America/New_York",
        hardwareConcurrency: 8,
      },
      humanize: { speed: 1.1, seed: 42 },
      engineMajor: 159,
      nowMs: 1_700_000_000_000,
    });
    expect(validateStickyProfileFingerprint(fp)).toEqual(fp);

    // Malformed / polluting fingerprints fail closed (null)
    expect(
      validateStickyProfileFingerprint({
        version: 2,
        renderProfile: { mode: "headless-new" },
        capturedAtMs: 1,
      }),
    ).toBeNull();
    expect(
      validateStickyProfileFingerprint({
        version: 1,
        renderProfile: { mode: "headless-new", hardwareConcurrency: 999 },
        capturedAtMs: 1,
      }),
    ).toBeNull();
    expect(
      validateStickyProfileFingerprint(
        JSON.parse('{"version":1,"renderProfile":{"mode":"headless-new"},"capturedAtMs":1,"__proto__":{}}'),
      ),
    ).toBeNull();

    // Restores sticky renderProfile + humanize when no explicit persona override is passed
    const restored = resolveStickyProfileOptions(fp, { supportedModes: ["headless-new"] });
    expect(restored.applied).toBe(true);
    expect(restored.renderProfile?.timeZone).toBe("America/New_York");
    expect(restored.renderProfile?.hardwareConcurrency).toBe(8);
    expect(restored.humanize).toEqual({ speed: 1.1, seed: 42 });
    expect(restored.stickyPersona?.id).toBe("macos-us-ny-1");

    // Explicit renderProfile fields overlay on top of sticky fingerprint; unsupported mode falls back safely
    const overlaid = resolveStickyProfileOptions(fp, {
      renderProfile: { mode: "xvfb", locale: "de-DE" },
      supportedModes: ["headless-new"],
      fallbackMode: "headless-new",
    });
    expect(overlaid.applied).toBe(true);
    expect(overlaid.renderProfile?.mode).toBe("headless-new");
    expect(overlaid.renderProfile?.locale).toBe("de-DE");
    expect(overlaid.renderProfile?.timeZone).toBe("America/New_York");

    // Explicit persona override bypasses sticky fingerprint
    const overridden = resolveStickyProfileOptions(fp, { persona: "linux-desktop" });
    expect(overridden.applied).toBe(false);
  });

  test("redacts challenge URLs and exposes challenge audit + webhook event types", () => {
    expect(redactChallengeUrl("https://user:secret@site.example:8443/login?token=abc#frag")).toBe(
      "https://site.example:8443/login",
    );
    expect(redactChallengeUrl("about:blank")).toBe("about:blank");
    expect(redactChallengeUrl("chrome-extension://abc/page.html?x=1")).toBe("chrome-extension:");
    expect(redactChallengeUrl("not-a-url")).toBe("");
    for (const ev of [
      "challenge.detected",
      "challenge.solved",
      "challenge.failed",
      "challenge.handoff_required",
    ] as const) {
      expect(isAuditEventType(ev)).toBe(true);
      expect((WEBHOOK_EVENTS as readonly string[]).includes(ev)).toBe(true);
    }
  });
});
