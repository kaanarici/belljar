import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BelljarError, type RenderProfile } from "@belljar/contracts";
import { buildChromeArgs, type ChromeOptions, writePreferences } from "../src/chrome.ts";
import { assertSafeChromeExtraArgs, ChromeArgRejectedError } from "../src/chrome-args-policy.ts";
import { resolvePersona } from "../src/index.ts";
import type { LeaseSpec } from "../src/lease.ts";
import { LocalLeaseProvider } from "../src/local-provider.ts";

const base: ChromeOptions = {
  executablePath: "chrome",
  major: 159,
  profile: { mode: "headless-new" },
  proxyPort: 4321,
};

function rejected(extraArgs: string[]): string | null {
  try {
    assertSafeChromeExtraArgs(extraArgs);
    return null;
  } catch (error) {
    expect(error).toBeInstanceOf(ChromeArgRejectedError);
    expect(error).toBeInstanceOf(BelljarError);
    return error instanceof ChromeArgRejectedError ? error.code : String(error);
  }
}

/** Every Chrome gets these. */
const STOCK = {
  webrtc: { ip_handling_policy: "disable_non_proxied_udp" },
  net: { network_prediction_options: 2 },
  profile: { default_content_setting_values: { webid_api: 2 } },
};
/** What Chrome finds in the profile folder it is started with. */
function preferences(profile: Partial<RenderProfile>): unknown {
  const dir = mkdtempSync(join(tmpdir(), "belljar-prefs-"));
  try {
    writePreferences(dir, { mode: "headless-new", ...profile });
    return JSON.parse(readFileSync(join(dir, "Default", "Preferences"), "utf8"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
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

    expect(preferences({ acceptLanguage: "de-DE,de;q=0.9,en-US;q=0.8" })).toEqual({
      ...STOCK,
      intl: { accept_languages: "de-DE,de,en-US" },
    });

    expect(
      () =>
        new LocalLeaseProvider({
          warmPoolSize: 0,
          extraChromeArgs: ["--proxy-server=http://evil:8080"],
        }),
    ).toThrow(ChromeArgRejectedError);
  });

  test("PDFs are downloaded instead of shown only when asked for", () => {
    expect(preferences({})).toEqual(STOCK);
    expect(preferences({ enablePdfViewer: true })).toEqual(STOCK);
    expect(preferences({ enablePdfViewer: false })).toEqual({
      ...STOCK,
      plugins: { always_open_pdf_externally: true },
    });
  });

  test("a Chrome that waits serves only leases that want exactly what it was started with", () => {
    class Kinds extends LocalLeaseProvider {
      keyFor(profile: Partial<RenderProfile>, more: Partial<LeaseSpec> = {}) {
        const renderProfile: RenderProfile = { mode: "headless-new", timeZone: "UTC", ...profile };
        const spec = { principalId: "p", egressPolicy: {}, deadlineMs: 0, renderProfile, ...more };
        return this.kindOf(spec).key;
      }
    }
    const kinds = new Kinds({ warmPoolSize: 0 });
    const stock = kinds.keyFor({});
    expect(stock).toBeDefined();
    // Can be changed later, or is what it would be anyway.
    for (const same of [{ colorScheme: "dark" }, { enablePdfViewer: true }, { locale: "en-US" }] as const)
      expect(kinds.keyFor(same)).toBe(stock);
    const { platform } = resolvePersona({ preset: "mobile" }).renderProfile;
    const others: Partial<RenderProfile>[] = [
      { timeZone: "Europe/Berlin" },
      { locale: "de-DE" },
      { acceptLanguage: "de" },
      { viewport: { width: 800, height: 600 } },
      { viewport: { width: 1280, height: 720, deviceScaleFactor: 2 } },
      { screen: { width: 1920, height: 1080 } },
      { windowPosition: { x: 10, y: 10 } },
      { mode: "headed" },
      { mobile: true },
      { enablePdfViewer: false },
      { platform },
    ];
    const keys = others.map((other) => kinds.keyFor(other));
    keys.push(kinds.keyFor({}, { egressPolicy: { spkiPins: ["abc="] } }));
    expect(new Set([stock, ...keys]).size).toBe(keys.length + 1);
    // Extensions are loaded into a Chrome of their own.
    expect(kinds.keyFor({}, { stagedExtensionDirs: ["/tmp/x"] })).toBeUndefined();
  });
});
