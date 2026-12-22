// SPDX-License-Identifier: Apache-2.0
// `belljar fetch`: reads a URL without a browser.
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { decodeUpstreamProxyConfig, parsePemCertificates } from "@belljar/contracts";
import {
  EncryptedProfileStore,
  type FetchPageOptions,
  FetchPolicyError,
  FileProfileStorage,
  fetchPage,
} from "@belljar/sdk";
import { parseAllow, policyFor } from "./allow.ts";
import { badRequest, type Command, type Flags, flag, option, repeated } from "./command.ts";

/** A key as 32 bytes, in hex, or in base64. */
function readMasterKey(path: string): Uint8Array {
  if (!existsSync(path))
    throw new FetchPolicyError("fetch_failed", `Profile master key file not found: ${path}`);
  const raw = readFileSync(path);
  const text = raw.toString("utf8").trim();
  const key = raw.length === 32 ? raw : Buffer.from(text, /^[0-9a-f]{64}$/i.test(text) ? "hex" : "base64");
  if (key.length === 32) return new Uint8Array(key);
  throw new Error(
    `Invalid profile master key file ${path}: expected 32 raw bytes, 64 hex chars, or 32-byte base64`,
  );
}

/** A saved login of this user. */
function profileFrom(flags: Flags, profileId: string): FetchPageOptions["profile"] {
  const home = process.env.BELLJAR_HOME?.trim() || join(homedir(), ".belljar");
  const dir = flags.text("profile-dir", "BELLJAR_PROFILE_DIR") ?? join(home, "profiles");
  const keyFile = flags.text("profile-key-file", "BELLJAR_PROFILE_KEY_FILE") ?? join(dir, "master.key");
  const store = new EncryptedProfileStore({
    masterKey: readMasterKey(keyFile),
    storage: new FileProfileStorage(dir),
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
      profile: profileId ? profileFrom(flags, profileId) : undefined,
      upstreamProxy: proxy ? proxyFrom(proxy) : undefined,
      caBundlePem: caBundle ? caBundleFrom(caBundle) : undefined,
      maxBytes: flags.whole("max-bytes"),
      timeoutMs: flags.whole("timeout-ms"),
    });
    return { payload: { ok: true, ...result }, text: result.content };
  },
};
