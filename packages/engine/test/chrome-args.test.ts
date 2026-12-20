import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BelljarError } from "@belljar/contracts";
import {
  assertSafeChromeExtraArgs,
  buildChromeArgs,
  ChromeArgRejectedError,
  seedChromeWebRtcPreferences,
} from "../src/chrome.ts";
import { resolveMergedPersona } from "../src/persona.ts";
import { LocalLeaseProvider } from "../src/pool.ts";
import { makeRenderKey } from "../src/slot-setup.ts";

const base = { renderProfile: { mode: "headless-new" as const }, proxyPort: 4321 };

function rejected(extraArgs: string[]): string | null {
  try {
    buildChromeArgs({ ...base, extraArgs }, "/tmp/profile");
    return null;
  } catch (error) {
    expect(error).toBeInstanceOf(ChromeArgRejectedError);
    expect(error).toBeInstanceOf(BelljarError);
    return error instanceof ChromeArgRejectedError ? error.code : String(error);
  }
}

describe("Chrome extraArgs guard", () => {
  test("refuses every switch that could bypass the egress broker, the CDP pipe, or the profile", () => {
    for (const arg of [
      "--proxy-server=http://evil:8080",
      "--proxy-bypass-list=*",
      "--no-proxy-server",
      "--proxy-pac-url=http://evil/pac",
      "--host-resolver-rules=MAP * 1.2.3.4",
      "--host-rules=MAP * 1.2.3.4",
      "--disable-web-security",
      "--remote-debugging-port=9222",
      "--remote-debugging-pipe",
      "--remote-debugging-address=0.0.0.0",
      "--user-data-dir=/tmp/other",
      "--ignore-certificate-errors",
      "--webrtc-ip-handling-policy=default",
      "--force-webrtc-ip-handling-policy",
      "--load-extension=/tmp/proxy-ext",
      "--disable-extensions-except=/tmp/proxy-ext",
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-seccomp-filter-sandbox",
      "--disable-namespace-sandbox",
      "--disable-gpu-sandbox",
      "--single-process",
      "--no-zygote",
      "--disable-site-isolation-trials",
      "--ssl-key-log-file=/tmp/keys.log",
      "--log-net-log=/tmp/net.json",
      "--disk-cache-dir=/tmp/shared-cache",
      "--renderer-cmd-prefix=/tmp/wrap",
      "--utility-cmd-prefix=/tmp/wrap",
      "--browser-subprocess-path=/tmp/helper",
      "--gpu-launcher=/tmp/wrap",
      "--remote-debugging-io-pipes=3,4",
      // Chromium also reads single-dash and mixed-case switches.
      "-proxy-server=http://evil:8080",
      "--Proxy-Server=http://evil:8080",
      "--HOST-RESOLVER-RULES=MAP * 1.2.3.4",
    ]) {
      expect(rejected([arg])).toBe("CHROME_ARG_REJECTED");
    }
  });

  test("refuses positional args (URLs and files Chrome would open unproxied) and the switch terminator", () => {
    for (const arg of [
      "file:///etc/passwd",
      "https://evil.test/",
      "/tmp/page.html",
      " --proxy-server=x",
      "--",
    ]) {
      expect(rejected([arg])).toBe("CHROME_ARG_REJECTED");
    }
  });

  test("a trailing reserved switch is refused even after harmless ones", () => {
    expect(rejected(["--foo-flag", "--disable-features=Foo", "--proxy-server=http://evil:1"])).toBe(
      "CHROME_ARG_REJECTED",
    );
  });

  test("harmless switches still pass through and the broker stays the only proxy", () => {
    const args = buildChromeArgs(
      { ...base, extraArgs: ["--foo-flag", "--disable-features=Foo"] },
      "/tmp/profile",
    );
    expect(args).toContain("--foo-flag");
    expect(args.filter((a) => a.startsWith("--proxy-server="))).toEqual([
      "--proxy-server=http://127.0.0.1:4321",
    ]);
    expect(args.filter((a) => a.startsWith("--user-data-dir="))).toEqual(["--user-data-dir=/tmp/profile"]);
    expect(() =>
      assertSafeChromeExtraArgs(["--window-position=0,0", "--force-color-profile=srgb"]),
    ).not.toThrow();
  });

  test("adds --disable-infobars unless SPKI pins are set, seeds intl.accept_languages, and validates LocalLeaseProvider extraChromeArgs", () => {
    const normalArgs = buildChromeArgs(base, "/tmp/profile");
    expect(normalArgs).toContain("--disable-infobars");

    const pinnedArgs = buildChromeArgs({ ...base, spkiPins: ["abc123="] }, "/tmp/profile");
    expect(pinnedArgs).not.toContain("--disable-infobars");

    expect(buildChromeArgs(base, "/tmp/profile", "darwin")).toContain("--use-mock-keychain");
    expect(buildChromeArgs(base, "/tmp/profile", "linux")).not.toContain("--use-mock-keychain");

    const dir = mkdtempSync(join(tmpdir(), "belljar-prefs-"));
    try {
      seedChromeWebRtcPreferences(dir, "de-DE,de;q=0.9,en-US;q=0.8");
      const prefs = JSON.parse(readFileSync(join(dir, "Default", "Preferences"), "utf8")) as {
        webrtc: { ip_handling_policy: string };
        intl?: { accept_languages: string };
      };
      expect(prefs.webrtc.ip_handling_policy).toBe("disable_non_proxied_udp");
      expect(prefs.intl?.accept_languages).toBe("de-DE,de,en-US");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    expect(
      () =>
        new LocalLeaseProvider({
          warmPoolSize: 0,
          extraChromeArgs: ["--proxy-server=http://evil:8080"],
        }),
    ).toThrow(ChromeArgRejectedError);
  });

  test("enablePdfViewer: false seeds always_open_pdf_externally, splits warm slots, and survives persona merges", () => {
    const dir = mkdtempSync(join(tmpdir(), "belljar-prefs-pdf-"));
    const prefsPath = join(dir, "Default", "Preferences");
    try {
      seedChromeWebRtcPreferences(dir);
      const stock = '{"webrtc":{"ip_handling_policy":"disable_non_proxied_udp"}}';
      expect(readFileSync(prefsPath, "utf8")).toBe(stock);
      seedChromeWebRtcPreferences(dir, undefined, {});
      expect(readFileSync(prefsPath, "utf8")).toBe(stock);
      seedChromeWebRtcPreferences(dir, undefined, { disablePdfViewer: false });
      expect(readFileSync(prefsPath, "utf8")).toBe(stock);
      seedChromeWebRtcPreferences(dir, "de-DE", { disablePdfViewer: true });
      expect(JSON.parse(readFileSync(prefsPath, "utf8"))).toEqual({
        webrtc: { ip_handling_policy: "disable_non_proxied_udp" },
        intl: { accept_languages: "de-DE" },
        plugins: { always_open_pdf_externally: true },
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    const stockKey = makeRenderKey({ mode: "headless-new", timeZone: "UTC" });
    expect(makeRenderKey({ mode: "headless-new", timeZone: "UTC", enablePdfViewer: true })).toBe(stockKey);
    expect(makeRenderKey({ mode: "headless-new", timeZone: "UTC", enablePdfViewer: false })).not.toBe(
      stockKey,
    );

    const merged = resolveMergedPersona("desktop", { mode: "headless-new", enablePdfViewer: false });
    expect(merged.renderProfile.enablePdfViewer).toBe(false);
    expect(merged.persona.renderProfile.enablePdfViewer).toBe(false);
  });
});
