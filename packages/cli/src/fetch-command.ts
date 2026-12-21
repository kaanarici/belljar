// SPDX-License-Identifier: Apache-2.0
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parsePemCertificates, SUPPORTED_PROXY_PROTOCOLS } from "@belljar/contracts/proxy";
import {
  createDefaultNavigationPolicyRegistry,
  EncryptedProfileStore,
  type FetchDnsLookup,
  type FetchOutputFormat,
  type FetchPageOptions,
  FetchPolicyError,
  FileProfileStorage,
  fetchPage,
  NAVIGATION_BLOCK_CATEGORIES,
  type NavigationBlockCategory,
  type NavigationPolicy,
  type NavigationPolicyRegistry,
  type UpstreamProxyConfig,
} from "@belljar/sdk";
import { parseAllowList } from "./allow.ts";
import {
  type CliCommandSpec,
  emitError,
  emitOutput,
  flag,
  formatCommandUsage,
  getStringList,
  getTrimmedString,
  option,
  parseCommandArgs,
  parsePositiveIntOption,
} from "./args.ts";

const PROFILE_ID_RE = /^[a-zA-Z0-9._-]{1,128}$/;
const VALID_FORMATS = new Set<string>(["markdown", "text", "html", "json"]);
const VALID_CATEGORIES = new Set<string>(NAVIGATION_BLOCK_CATEGORIES);

export const FETCH_COMMAND_SPEC: CliCommandSpec = {
  name: "fetch",
  usageLine: "fetch <url> --allow <origin> [options]",
  summary:
    "Fetch a URL directly to Markdown, plain text, HTML, or JSON without launching Chrome, enforcing SSRF guards and navigation policies.",
  allowPositionals: true,
  options: {
    allow: {
      type: "string",
      multiple: true,
      valueName: "<origin>",
      help: "Allowed egress origin (repeatable; use '*' for public internet)",
    },
    format: option("<markdown|text|html|json>", "Output format (default: markdown)"),
    policy: option("<name>", "Named navigation policy (e.g. corp-safe, strict-read-only, no-social)"),
    "policy-file": option("<path>", "Optional JSON file containing custom NavigationPolicy definition(s)"),
    "block-host": {
      type: "string",
      multiple: true,
      valueName: "<host>",
      help: "Blocked host/domain with dot-boundary matching (repeatable)",
    },
    "block-pattern": {
      type: "string",
      multiple: true,
      valueName: "<pattern>",
      help: "Blocked URL or path wildcard pattern (repeatable)",
    },
    "block-category": {
      type: "string",
      multiple: true,
      valueName: "<trackers|social|file_shares>",
      help: "Built-in category block list to apply (repeatable)",
    },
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
};

export interface FetchCommandDeps {
  readonly policyRegistry?: NavigationPolicyRegistry;
  readonly lookup?: FetchDnsLookup;
}

function resolveProfileDir(explicit: string | undefined): string {
  const configured = explicit ?? process.env.BELLJAR_PROFILE_DIR?.trim();
  if (configured) return resolve(configured);
  const belljarHome = process.env.BELLJAR_HOME?.trim();
  return belljarHome
    ? resolve(join(belljarHome, "profiles"))
    : resolve(join(homedir(), ".belljar", "profiles"));
}

function resolveKeyFile(explicit: string | undefined, storeDir: string): string {
  const configured = explicit ?? process.env.BELLJAR_PROFILE_KEY_FILE?.trim();
  return configured ? resolve(configured) : join(storeDir, "master.key");
}

function parseMasterKey(raw: Buffer, keyFilePath: string): Uint8Array {
  if (raw.byteLength === 32) return new Uint8Array(raw);
  const text = raw.toString("utf8").trim();
  if (/^[0-9a-fA-F]{64}$/.test(text)) return new Uint8Array(Buffer.from(text, "hex"));
  const b64 = Buffer.from(text, "base64");
  if (b64.byteLength === 32 && b64.toString("base64").replace(/=+$/, "") === text.replace(/=+$/, "")) {
    return new Uint8Array(b64);
  }
  throw new Error(
    `Invalid profile master key file ${keyFilePath}: expected 32 raw bytes, 64 hex chars, or 32-byte base64`,
  );
}

function loadPoliciesFromFile(registry: NavigationPolicyRegistry, filePath: string): void {
  const resolvedPath = resolve(filePath);
  const raw = JSON.parse(readFileSync(resolvedPath, "utf8")) as unknown;
  const entries = Array.isArray(raw) ? raw : [raw];
  for (const entry of entries) {
    if (!entry || typeof entry !== "object" || typeof (entry as { name?: unknown }).name !== "string") {
      throw new Error(
        `Invalid NavigationPolicy entry in ${resolvedPath}: expected object with string "name"`,
      );
    }
    registry.register(entry as NavigationPolicy);
  }
}

function loadCliProfileStore(profileIdRaw: string, storeDir: string, keyFile: string): EncryptedProfileStore {
  if (!PROFILE_ID_RE.test(profileIdRaw) || profileIdRaw === "." || profileIdRaw === "..") {
    throw new FetchPolicyError("fetch_failed", `Invalid --profile id "${profileIdRaw}"`);
  }
  if (!existsSync(keyFile)) {
    throw new FetchPolicyError("fetch_failed", `Profile master key file not found: ${keyFile}`);
  }
  const masterKey = parseMasterKey(readFileSync(keyFile), keyFile);
  return new EncryptedProfileStore({ masterKey, storage: new FileProfileStorage(storeDir) });
}

function errorCodeFor(error: unknown): string {
  if (error instanceof FetchPolicyError) return error.code;
  if (error && typeof error === "object" && "reason" in error && typeof error.reason === "string") {
    return error.reason;
  }
  if (error && typeof error === "object" && "code" in error && typeof error.code === "string") {
    return error.code.toLowerCase();
  }
  return "fetch_failed";
}

export async function runFetchCommand(argv: readonly string[], deps: FetchCommandDeps = {}): Promise<number> {
  const usageText = formatCommandUsage(FETCH_COMMAND_SPEC);
  const parsed = parseCommandArgs(argv, FETCH_COMMAND_SPEC.options, true, usageText);
  if (parsed.kind === "help") {
    console.log(usageText);
    return 0;
  }
  const jsonOnly = parsed.kind === "ok" ? parsed.values.json === true : argv.includes("--json");
  if (parsed.kind === "error") return emitError(jsonOnly, "bad_request", parsed.message, 1);

  if (parsed.positionals.length !== 1) {
    const msg =
      parsed.positionals.length === 0
        ? `Missing <url>.\n\n${usageText}`
        : `Unexpected extra argument(s): ${parsed.positionals.slice(1).join(" ")}\n\n${usageText}`;
    return emitError(jsonOnly, "bad_request", msg, 1);
  }
  const targetUrl = parsed.positionals[0] ?? "";

  const allowCheck = parseAllowList(getStringList(parsed.values.allow), {
    allowLoopback: true,
    flagName: "--allow",
  });
  if (!allowCheck.ok) return emitError(jsonOnly, allowCheck.code, allowCheck.message, 1);

  const formatRaw = getTrimmedString(parsed.values.format) ?? "markdown";
  if (!VALID_FORMATS.has(formatRaw)) {
    return emitError(
      jsonOnly,
      "bad_request",
      `Invalid --format "${formatRaw}" (expected markdown|text|html|json)`,
      1,
    );
  }
  const categoriesRaw = getStringList(parsed.values["block-category"]);
  const categories: NavigationBlockCategory[] = [];
  for (const cat of categoriesRaw) {
    const norm = cat.trim();
    if (!VALID_CATEGORIES.has(norm)) {
      return emitError(
        jsonOnly,
        "bad_request",
        `Invalid --block-category "${cat}" (expected trackers|social|file_shares)`,
        1,
      );
    }
    categories.push(norm as NavigationBlockCategory);
  }

  const maxBytesCheck = parsePositiveIntOption("--max-bytes", getTrimmedString(parsed.values["max-bytes"]));
  if (!maxBytesCheck.ok) return emitError(jsonOnly, "bad_request", maxBytesCheck.error, 1);
  const timeoutCheck = parsePositiveIntOption("--timeout-ms", getTrimmedString(parsed.values["timeout-ms"]));
  if (!timeoutCheck.ok) return emitError(jsonOnly, "bad_request", timeoutCheck.error, 1);

  const policyName = getTrimmedString(parsed.values.policy);
  const policyFile = getTrimmedString(parsed.values["policy-file"]);
  const blockedHosts = getStringList(parsed.values["block-host"]);
  const blockedPatterns = getStringList(parsed.values["block-pattern"]);
  const method = getTrimmedString(parsed.values.method);
  const profileId = getTrimmedString(parsed.values.profile);
  const proxyRaw = getTrimmedString(parsed.values.proxy);
  const caBundlePath = getTrimmedString(parsed.values["ca-bundle"]);
  let upstreamProxy: UpstreamProxyConfig | undefined;
  if (proxyRaw !== undefined) {
    const parsedProxy = URL.parse(proxyRaw);
    if (!parsedProxy || !SUPPORTED_PROXY_PROTOCOLS.has(parsedProxy.protocol) || !parsedProxy.hostname) {
      return emitError(
        jsonOnly,
        "bad_request",
        "Invalid --proxy URL (expected http, https, socks5, or socks5h)",
        1,
      );
    }
    upstreamProxy = { url: proxyRaw, tier: "isp" };
  }

  try {
    let caBundlePem: string | undefined;
    if (caBundlePath !== undefined) {
      const resolvedCaPath = resolve(caBundlePath);
      if (!existsSync(resolvedCaPath)) {
        return emitError(jsonOnly, "bad_request", `CA bundle file not found: ${resolvedCaPath}`, 1);
      }
      caBundlePem = readFileSync(resolvedCaPath, "utf8");
      parsePemCertificates(caBundlePem);
    }
    const registry = deps.policyRegistry ?? createDefaultNavigationPolicyRegistry();
    if (policyFile) loadPoliciesFromFile(registry, policyFile);

    const allowedOrigins = [
      ...allowCheck.value.allowedOrigins,
      ...(allowCheck.value.allowPublicInternet ? ["*"] : []),
    ];
    let profile: FetchPageOptions["profile"];
    if (profileId) {
      const storeDir = resolveProfileDir(getTrimmedString(parsed.values["profile-dir"]));
      const keyFile = resolveKeyFile(getTrimmedString(parsed.values["profile-key-file"]), storeDir);
      const principalId =
        getTrimmedString(parsed.values.principal) ??
        process.env.BELLJAR_DAEMON_PRINCIPAL?.trim() ??
        "local-user";
      profile = { store: loadCliProfileStore(profileId, storeDir, keyFile), profileId, principalId };
    }

    const result = await fetchPage(targetUrl, {
      format: formatRaw as FetchOutputFormat,
      ...(allowedOrigins.length > 0 ? { allowedOrigins } : {}),
      ...(allowCheck.value.allowLoopbackOrigins.length > 0
        ? { allowLoopbackOrigins: allowCheck.value.allowLoopbackOrigins }
        : {}),
      ...(policyName ? { policy: policyName, policyRegistry: registry } : {}),
      ...(blockedHosts.length > 0 ? { blockedHosts } : {}),
      ...(blockedPatterns.length > 0 ? { blockedPatterns } : {}),
      ...(categories.length > 0 ? { categories } : {}),
      ...(parsed.values["read-only"] === true ? { readOnly: true } : {}),
      ...(method ? { method } : {}),
      ...(profile ? { profile } : {}),
      ...(upstreamProxy ? { upstreamProxy } : {}),
      ...(caBundlePem !== undefined ? { caBundlePem } : {}),
      ...(maxBytesCheck.value !== undefined ? { maxBytes: maxBytesCheck.value } : {}),
      ...(timeoutCheck.value !== undefined ? { timeoutMs: timeoutCheck.value } : {}),
      ...(deps.lookup ? { lookup: deps.lookup } : {}),
    });

    emitOutput(jsonOnly, { ok: true, ...result }, result.content);
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return emitError(jsonOnly, errorCodeFor(error), message, 1);
  }
}
