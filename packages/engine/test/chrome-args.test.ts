import { describe, expect, test } from "bun:test";
import { BelljarError } from "@belljar/contracts";
import { assertSafeChromeExtraArgs, buildChromeArgs, ChromeArgRejectedError } from "../src/chrome.ts";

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
      "--disable-site-isolation-trials",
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
});
