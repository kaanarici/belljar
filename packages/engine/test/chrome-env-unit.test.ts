// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import { buildChromeEnv } from "../src/chrome.ts";

describe("buildChromeEnv strict allowlist (Chrome-free)", () => {
  test("forwards only minimal safe OS, display, locale, temp, cert, and font vars", () => {
    const input: NodeJS.ProcessEnv = {
      PATH: "/usr/bin:/bin",
      HOME: "/tmp/belljar-home",
      TMPDIR: "/tmp/belljar-tmp",
      USER: "belljar",
      LOGNAME: "belljar",
      SHELL: "/bin/sh",
      LANG: "en_US.UTF-8",
      LC_ALL: "en_US.UTF-8",
      LC_CTYPE: "UTF-8",
      TZ: "UTC",
      DISPLAY: ":99",
      WAYLAND_DISPLAY: "wayland-0",
      XAUTHORITY: "/run/user/1000/.mutter-Xwaylandauth",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
      XDG_RUNTIME_DIR: "/run/user/1000",
      XDG_CONFIG_HOME: "/tmp/belljar-home/.config",
      XDG_CACHE_HOME: "/tmp/belljar-home/.cache",
      SSL_CERT_FILE: "/etc/ssl/certs/ca-certificates.crt",
      SSL_CERT_DIR: "/etc/ssl/certs",
      FONTCONFIG_PATH: "/etc/fonts",
      FONTCONFIG_FILE: "/etc/fonts/fonts.conf",
      // Sensitive and unknown vars that MUST be stripped:
      HTTPS_PROXY: "http://proxyuser:proxypass@proxy.corp:8443",
      HTTP_PROXY: "http://proxy.corp:8080",
      ALL_PROXY: "socks5://proxy.corp:1080",
      https_proxy: "http://proxy.corp:8443",
      http_proxy: "http://proxy.corp:8080",
      DATABASE_URL: "postgres://user:pass@db.internal:5432/prod",
      APP_DATABASE_URL: "postgres://user:pass@db.internal:5432/app",
      STRIPE_SECRET_KEY: "sk_live_dummy",
      OPENAI_API_KEY: "sk-proj-dummy",
      ANTHROPIC_API_KEY: "sk-ant-dummy",
      AWS_ACCESS_KEY_ID: "AKIAIOSFODNN7EXAMPLE",
      AWS_SECRET_ACCESS_KEY: "dummy-aws-secret",
      AWS_REGION: "us-east-1",
      CUSTOM_TOKEN: "tok_12345",
      CUSTOM_APP_FLAG: "must-not-leak",
      XDG_SECRET_TOKEN: "must-not-leak",
      LC_PROXY: "http://proxy.corp:8080",
    };

    const env = buildChromeEnv(input, {}, {}, "darwin");

    expect(env).toEqual({
      PATH: "/usr/bin:/bin",
      HOME: "/tmp/belljar-home",
      TMPDIR: "/tmp/belljar-tmp",
      USER: "belljar",
      LOGNAME: "belljar",
      SHELL: "/bin/sh",
      LANG: "en_US.UTF-8",
      LC_ALL: "en_US.UTF-8",
      LC_CTYPE: "UTF-8",
      TZ: "UTC",
      DISPLAY: ":99",
      WAYLAND_DISPLAY: "wayland-0",
      XAUTHORITY: "/run/user/1000/.mutter-Xwaylandauth",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
      XDG_RUNTIME_DIR: "/run/user/1000",
      XDG_CONFIG_HOME: "/tmp/belljar-home/.config",
      XDG_CACHE_HOME: "/tmp/belljar-home/.cache",
      SSL_CERT_FILE: "/etc/ssl/certs/ca-certificates.crt",
      SSL_CERT_DIR: "/etc/ssl/certs",
      FONTCONFIG_PATH: "/etc/fonts",
      FONTCONFIG_FILE: "/etc/fonts/fonts.conf",
    });

    for (const leaked of [
      "HTTPS_PROXY",
      "HTTP_PROXY",
      "ALL_PROXY",
      "https_proxy",
      "http_proxy",
      "DATABASE_URL",
      "APP_DATABASE_URL",
      "STRIPE_SECRET_KEY",
      "OPENAI_API_KEY",
      "ANTHROPIC_API_KEY",
      "AWS_ACCESS_KEY_ID",
      "AWS_SECRET_ACCESS_KEY",
      "AWS_REGION",
      "CUSTOM_TOKEN",
      "CUSTOM_APP_FLAG",
      "XDG_SECRET_TOKEN",
      "LC_PROXY",
    ]) {
      expect(env[leaked]).toBeUndefined();
    }
  });

  test("applies render profile timeZone on all platforms and locale LANG override on Linux only", () => {
    const base = { PATH: "/usr/bin", LANG: "en_US.UTF-8", TZ: "UTC", OPENAI_API_KEY: "secret" };

    const linuxEnv = buildChromeEnv(base, { timeZone: "Europe/Berlin", locale: "de-DE" }, {}, "linux");
    expect(linuxEnv).toEqual({ PATH: "/usr/bin", LANG: "de_DE.UTF-8", TZ: "Europe/Berlin" });

    const darwinEnv = buildChromeEnv(base, { timeZone: "America/New_York", locale: "de-DE" }, {}, "darwin");
    expect(darwinEnv).toEqual({ PATH: "/usr/bin", LANG: "en_US.UTF-8", TZ: "America/New_York" });
  });
});
