// SPDX-License-Identifier: Apache-2.0
// Security policy for operator-supplied Chrome extra arguments: reserved switches and security-critical features.
import { BelljarError } from "@belljar/contracts";

/**
 * Switches Belljar owns: routing through the egress broker, the CDP pipe, the profile directory, WebRTC's
 * proxied-UDP policy, identity/persona switches, TLS/CORS policy, and the sandbox. An extra arg that repeats
 * one would silently win (Chrome keeps the last value) and bypass Belljar's confinement or persona invariants.
 */
const RESERVED_CHROME_SWITCHES: ReadonlySet<string> = new Set([
  "proxy-server",
  "proxy-bypass-list",
  "no-proxy-server",
  "proxy-pac-url",
  "proxy-auto-detect",
  "host-resolver-rules",
  "host-rules",
  "disable-web-security",
  "disable-blink-features",
  "remote-debugging-port",
  "remote-debugging-pipe",
  "remote-debugging-address",
  "remote-allow-origins",
  "remote-debugging-io-pipes",
  "user-data-dir",
  "profile-directory",
  "user-agent",
  "lang",
  "window-size",
  "screen-info",
  "js-flags",
  "ignore-certificate-errors",
  "ignore-certificate-errors-spki-list",
  "ignore-ssl-errors",
  "ignore-urlfetcher-cert-requests",
  "allow-file-access-from-files",
  "allow-running-insecure-content",
  "allow-insecure-localhost",
  "unsafely-treat-insecure-origin-as-secure",
  "webrtc-ip-handling-policy",
  "force-webrtc-ip-handling-policy",
  "load-extension",
  "load-component-extension",
  "enable-unsafe-extension-debugging",
  "disable-extensions-except",
  "no-sandbox",
  "disable-setuid-sandbox",
  "disable-seccomp-filter-sandbox",
  "disable-namespace-sandbox",
  "disable-gpu-sandbox",
  "single-process",
  "no-zygote",
  "disable-site-isolation-trials",
  "disable-site-isolation-for-policy",
  "ssl-key-log-file",
  "log-net-log",
  "disk-cache-dir",
  "renderer-cmd-prefix",
  "utility-cmd-prefix",
  "browser-subprocess-path",
  "gpu-launcher",
]);

/** Chromium security/isolation features that extra `--disable-features=...` arguments may never disable. */
const FORBIDDEN_DISABLED_FEATURES: ReadonlySet<string> = new Set([
  "siteperprocess",
  "isolateorigins",
  "strictoriginisolation",
  "blockinsecureprivatenetworkrequests",
  "privatenetworkaccessrespectpreflightresults",
  "privatenetworkaccesssendpreflights",
  "webrtchidelocalipswithmdns",
  "outofblinkcors",
  "crossoriginopenerpolicy",
  "sameoriginbydefaultcookies",
  "cookieswithoutsamesitemustbesecure",
  "autoupgrademixedcontent",
]);

export class ChromeArgRejectedError extends BelljarError {
  readonly code = "CHROME_ARG_REJECTED" as const;
  readonly arg: string;

  constructor(arg: string, detail: string) {
    super(`Chrome extra arg rejected (${detail}): ${arg}`);
    this.name = "ChromeArgRejectedError";
    this.arg = arg;
  }
}

/** Parses `--disable-features=...` or `-disable-features=...` case-insensitively; returns null for other switches. */
export function parseDisableFeaturesSwitch(arg: string): readonly string[] | null {
  const match = /^--?disable-features(?:=(.*))?$/i.exec(arg);
  if (!match) return null;
  if (match[1] === undefined) {
    throw new ChromeArgRejectedError(arg, "disable-features requires =value form");
  }
  return match[1]
    .split(",")
    .map((feat) => feat.trim())
    .filter((feat) => feat.length > 0);
}

/** Throws `ChromeArgRejectedError` for any extra arg that overrides a reserved switch or disables security features. */
export function assertSafeChromeExtraArgs(extraArgs: readonly string[]): void {
  for (const arg of extraArgs) {
    if (typeof arg !== "string") throw new ChromeArgRejectedError(String(arg), "not a string");
    // Chromium reads `--name` and `-name` case-insensitively; anything else is a URL or file it would open.
    const match = /^--?([^=]*)/.exec(arg);
    if (!match) throw new ChromeArgRejectedError(arg, "only switches are allowed");
    const name = (match[1] ?? "").toLowerCase();
    if (name === "") throw new ChromeArgRejectedError(arg, "switch terminator is not allowed");
    if (RESERVED_CHROME_SWITCHES.has(name)) throw new ChromeArgRejectedError(arg, "reserved switch");
    if (name === "disable-features") {
      const features = parseDisableFeaturesSwitch(arg);
      if (!features) throw new ChromeArgRejectedError(arg, "invalid disable-features switch");
      for (const feat of features) {
        const baseName = (feat.split(":")[0] ?? "").toLowerCase();
        if (FORBIDDEN_DISABLED_FEATURES.has(baseName)) {
          throw new ChromeArgRejectedError(arg, `forbidden disabled feature "${feat}"`);
        }
      }
    }
  }
}
