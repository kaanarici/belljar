// SPDX-License-Identifier: Apache-2.0
// `belljar fetch`: reads a URL without a browser.
import { existsSync, readFileSync } from "node:fs";
import { decodeUpstreamProxyConfig, parsePemCertificates } from "@belljar/contracts";
import { type FetchPageOptions, fetchPage } from "@belljar/sdk";
import { parseAllow, policyFor } from "./allow.ts";
import { badRequest, type Command, type Flags, flag, option, repeated } from "./command.ts";

/** A login that a server on this machine saved. */
async function profileFrom(flags: Flags, profileId: string): Promise<FetchPageOptions["profile"]> {
  const { LoginFolder } = await import("@belljar/daemon");
  const { store } = new LoginFolder({
    dir: flags.text("profile-dir", "BELLJAR_PROFILE_DIR"),
    keyFile: flags.text("profile-key-file", "BELLJAR_PROFILE_KEY_FILE"),
  });
  return {
    store,
    profileId,
    principalId: flags.text("principal", "BELLJAR_DAEMON_PRINCIPAL") ?? "local-user",
  };
}

function proxyFrom(url: string) {
  const proxy = decodeUpstreamProxyConfig({ url });
  if (proxy.ok) return proxy.value;
  throw badRequest("Invalid --proxy URL (expected http, https, socks5, or socks5h)");
}

function caBundleFrom(path: string): string {
  if (!existsSync(path)) throw badRequest(`CA bundle file not found: ${path}`);
  const pem = readFileSync(path, "utf8");
  parsePemCertificates(pem);
  return pem;
}

export const FETCH: Command = {
  usage: "fetch <url> --allow <origin> [options]",
  summary:
    "Fetch a URL directly to Markdown, plain text, HTML, or JSON without launching Chrome, reaching only what --allow names.",
  takes: [1, 1],
  options: {
    allow: repeated("<origin>", "Allowed egress origin (repeatable; use '*' for public internet)"),
    format: option("<markdown|text|html|json>", "Output format (default: markdown)"),
    "read-only": flag("Refuse non-GET/HEAD HTTP methods"),
    method: option("<METHOD>", "HTTP method (default: GET)"),
    profile: option("<id>", "Encrypted profile id for authenticated cookie injection"),
    "profile-dir": option(
      "<dir>",
      "Encrypted profile store directory (default: $BELLJAR_PROFILE_DIR or ~/.belljar/profiles)",
    ),
    "profile-key-file": option(
      "<path>",
      "32-byte profile master key file (default: $BELLJAR_PROFILE_KEY_FILE or <profile-dir>/master.key)",
    ),
    principal: option("<id>", "Profile principal id (default: $BELLJAR_DAEMON_PRINCIPAL or local-user)"),
    proxy: option("<url>", "Upstream proxy URL (http, https, socks5, or socks5h; tier defaults to isp)"),
    "ca-bundle": option("<path>", "PEM CA certificate bundle path for custom/intercepting TLS roots"),
    "max-bytes": option("<bytes>", "Maximum response body size in bytes (default: 2097152, max: 10485760)"),
    "timeout-ms": option("<ms>", "Request timeout in milliseconds (default: 15000)"),
    json: flag("Emit structured JSON output"),
  },
  async run([url = ""], flags) {
    const allow = parseAllow(flags.list("allow"), { isLoopbackAllowed: true });
    const { allowedOrigins = [], allowLoopbackOrigins } = policyFor(allow);
    const [profileId, proxy, caBundle] = ["profile", "proxy", "ca-bundle"].map((name) => flags.text(name));
    const result = await fetchPage(url, {
      format: flags.oneOf("format", ["markdown", "text", "html", "json"]),
      allowedOrigins: allow.includes("*") ? [...allowedOrigins, "*"] : allowedOrigins,
      allowLoopbackOrigins,
      readOnly: flags.on("read-only"),
      method: flags.text("method"),
      profile: profileId ? await profileFrom(flags, profileId) : undefined,
      upstreamProxy: proxy ? proxyFrom(proxy) : undefined,
      caBundlePem: caBundle ? caBundleFrom(caBundle) : undefined,
      maxBytes: flags.whole("max-bytes"),
      timeoutMs: flags.whole("timeout-ms"),
    });
    return { payload: { ok: true, ...result }, text: result.content };
  },
};
