// SPDX-License-Identifier: Apache-2.0
import { openProfileKey, resolveProfileDir } from "@belljar/daemon/profile-dir";
import { EncryptedProfileStore, FileProfileStorage } from "@belljar/sdk";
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

function profileUsage(): string {
  return [
    "belljar profile <subcommand> [options]",
    "",
    "Manage encrypted Belljar browser profiles.",
    "",
    "Subcommands:",
    "  import --from-chrome <dir> --domain <host> [options]",
    "      Import domain-filtered cookies from a local Chrome profile (read-only)",
    "      into an AES-256-GCM encrypted Belljar profile.",
    "",
    'Run "belljar profile import --help" for options.',
  ].join("\n");
}

const PROFILE_IMPORT_SPEC: CliCommandSpec = {
  name: "profile import",
  usageLine: "profile import --from-chrome <dir> --domain <host> [options]",
  summary:
    "Import domain-filtered cookies from a local Chrome profile into an encrypted Belljar profile without modifying the source profile.",
  allowPositionals: false,
  options: {
    "from-chrome": option("<dir>", "Chrome user-data-dir or profile directory (read-only)"),
    "chrome-profile": option(
      "<name>",
      "Chrome profile subdirectory when given a user-data-dir (default: Default)",
    ),
    domain: {
      type: "string",
      multiple: true,
      valueName: "<host>",
      help: "Domain filter to import (repeatable; matches host and subdomains)",
    },
    profile: option("<id>", "Target Belljar profile id (default: default)"),
    principal: option(
      "<id>",
      "Principal id bound in profile AAD (default: local-user, env: BELLJAR_DAEMON_PRINCIPAL)",
    ),
    "store-dir": option(
      "<dir>",
      "Encrypted profile store directory (default: $BELLJAR_PROFILE_DIR or ~/.belljar/profiles)",
    ),
    "key-file": option("<path>", "32-byte profile master key file (created 0600 if missing)"),
    origin: {
      type: "string",
      multiple: true,
      valueName: "<origin>",
      help: "Explicit allowed origin bound in profile AAD (repeatable)",
    },
    "ttl-ms": option("<ms>", "Optional profile TTL in milliseconds"),
    "chrome-path": option("<path>", "Override Chrome executable path"),
    "system-keychain": flag(
      "On macOS, unlock cookies via the OS login keychain instead of Chrome's mock keychain",
    ),
    json: flag("Emit JSON output"),
  },
};

function validateProfileId(raw: string): string | null {
  if (!PROFILE_ID_RE.test(raw) || raw === "." || raw === "..") return null;
  return raw;
}

function errorCodeFor(error: unknown): string {
  if (error && typeof error === "object" && "reason" in error && typeof error.reason === "string") {
    return error.reason;
  }
  if (error && typeof error === "object" && "code" in error && typeof error.code === "string") {
    return error.code.toLowerCase();
  }
  return "profile_import_failed";
}

function formatPlainImportSummary(payload: {
  profileId: string;
  principalId: string;
  version: number;
  updated: boolean;
  storeDir: string;
  domains: readonly string[];
  imported: number;
  unchanged: number;
  filteredOut: number;
  expired: number;
  totalCookies: number;
  conflicts: ReadonlyArray<{ name: string; domain: string; path: string; kind: string; reason: string }>;
}): string {
  const lines = [
    `Imported ${payload.imported} cookie(s) into encrypted profile "${payload.profileId}" ` +
      `(v${payload.version}, principal=${payload.principalId}, total=${payload.totalCookies}, ` +
      `unchanged=${payload.unchanged}, filtered_out=${payload.filteredOut}, expired=${payload.expired}` +
      `${payload.updated ? "" : ", no_changes"})`,
    `Store: ${payload.storeDir}`,
    `Domains: ${payload.domains.join(", ")}`,
  ];
  if (payload.conflicts.length > 0) {
    lines.push(`Conflicts (${payload.conflicts.length} not overwritten):`);
    for (const c of payload.conflicts) {
      lines.push(`  - ${c.name} (${c.domain}, path=${c.path}): ${c.kind} (${c.reason})`);
    }
  }
  return lines.join("\n");
}

async function runProfileImport(argv: readonly string[]): Promise<number> {
  const usageText = formatCommandUsage(PROFILE_IMPORT_SPEC);
  const parsed = parseCommandArgs(argv, PROFILE_IMPORT_SPEC.options, false, usageText);
  if (parsed.kind === "help") {
    console.log(usageText);
    return 0;
  }
  const jsonOnly = parsed.kind === "ok" ? parsed.values.json === true : argv.includes("--json");
  if (parsed.kind === "error") {
    return emitError(jsonOnly, "bad_request", parsed.message, 1);
  }

  const fromChromeDir = getTrimmedString(parsed.values["from-chrome"]);
  if (!fromChromeDir) {
    return emitError(
      jsonOnly,
      "bad_request",
      `Missing required option --from-chrome <dir>.\n\n${usageText}`,
      1,
    );
  }
  const domains = getStringList(parsed.values.domain);
  if (domains.length === 0) {
    return emitError(jsonOnly, "bad_request", `Missing required option --domain <host>.\n\n${usageText}`, 1);
  }

  const profileIdRaw = getTrimmedString(parsed.values.profile) ?? "default";
  const profileId = validateProfileId(profileIdRaw);
  if (!profileId) {
    return emitError(jsonOnly, "invalid_profile_id", `Invalid --profile id "${profileIdRaw}"`, 1);
  }

  const principalId =
    getTrimmedString(parsed.values.principal) ?? process.env.BELLJAR_DAEMON_PRINCIPAL?.trim() ?? "local-user";
  const ttlCheck = parsePositiveIntOption("--ttl-ms", getTrimmedString(parsed.values["ttl-ms"]));
  if (!ttlCheck.ok) {
    return emitError(jsonOnly, "bad_request", ttlCheck.error, 1);
  }

  const profiles = resolveProfileDir({
    dir: getTrimmedString(parsed.values["store-dir"]),
    keyFile: getTrimmedString(parsed.values["key-file"]),
  });
  const { dir: storeDir, keyFile } = profiles;
  const chromeProfileName = getTrimmedString(parsed.values["chrome-profile"]) ?? "Default";
  const chromePath = getTrimmedString(parsed.values["chrome-path"]);
  const allowedOrigins = getStringList(parsed.values.origin);
  const useSystemKeychain = parsed.values["system-keychain"] === true;

  try {
    const { key, created: keyCreated } = openProfileKey(profiles);
    const storage = new FileProfileStorage(storeDir);
    const store = new EncryptedProfileStore({ masterKey: key, storage });
    const result = await store.importFromChrome({
      principalId,
      profileId,
      fromChromeDir,
      domains,
      chromeProfileName,
      useSystemKeychain,
      ...(chromePath ? { chromePath } : {}),
      ...(allowedOrigins.length > 0 ? { allowedOrigins } : {}),
      ...(ttlCheck.value !== undefined ? { ttlMs: ttlCheck.value } : {}),
    });

    const payload = {
      ok: true,
      profileId: result.metadata.profileId,
      principalId: result.metadata.principalId,
      version: result.metadata.version,
      updated: result.updated,
      storeDir,
      keyFile,
      keyCreated,
      domains: [...result.normalizedDomains],
      allowedOrigins: [...result.metadata.allowedOrigins],
      imported: result.importedCount,
      unchanged: result.unchangedCount,
      filteredOut: result.filteredOutCount,
      expired: result.expiredCount,
      totalCookies: result.totalCookies,
      conflicts: result.conflicts,
    };
    emitOutput(jsonOnly, payload, formatPlainImportSummary(payload));
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return emitError(jsonOnly, errorCodeFor(error), message, 1);
  }
}

export async function runProfileCommand(argv: readonly string[]): Promise<number> {
  const [sub, ...rest] = argv;
  if (!sub || sub === "-h" || sub === "--help") {
    console.log(profileUsage());
    return 0;
  }
  if (sub === "import") {
    return runProfileImport(rest);
  }
  const jsonOnly = rest.includes("--json");
  return emitError(jsonOnly, "bad_request", `Unknown profile subcommand: ${sub}\n\n${profileUsage()}`, 1);
}
