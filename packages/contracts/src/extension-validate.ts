// SPDX-License-Identifier: Apache-2.0
// Confined Manifest V3 Chrome extension manifest validator, permission blocklist, and archive validator.
import { BelljarError } from "./errors.ts";
import { sha256Hex } from "./s3-sigv4.ts";
import { normalizeZipPath, parseZipEntries, type ZipFileEntry } from "./zip.ts";

export const MAX_EXTENSION_ZIP_BYTES = 10 * 1024 * 1024;
export const MAX_EXTENSION_UNPACKED_BYTES = 25 * 1024 * 1024;
export const MAX_EXTENSION_FILES = 512;
export const MAX_EXTENSIONS_PER_LEASE = 8;
export const MAX_EXTENSION_MANIFEST_BYTES = 256 * 1024;

/** Permissions that could bypass HostEgressBroker, Quiet CDP, host process isolation, or WebRTC rules. */
export const BLOCKED_EXTENSION_PERMISSIONS: ReadonlySet<string> = new Set([
  "proxy",
  "debugger",
  "nativeMessaging",
  "vpnProvider",
  "webRequestBlocking",
  "webRequestAuthProvider",
  "enterprise.deviceAttributes",
  "enterprise.hardwarePlatform",
  "enterprise.networkingAttributes",
  "enterprise.platformKeys",
  "platformKeys",
  "certificateProvider",
  "management",
  "privacy",
  "browsingData",
  "downloads.open",
]);

/** Manifest keys refused to prevent self-updating code, native plugins, or browser-setting overrides. */
export const BLOCKED_MANIFEST_FIELDS: ReadonlySet<string> = new Set([
  "update_url",
  "nacl_modules",
  "plugins",
  "chrome_settings_overrides",
  "file_system_provider_capabilities",
  "sandbox",
]);

const VERSION_RE = /^\d+(?:\.\d+){0,3}$/;
const POLLUTING_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export class ExtensionValidationError extends BelljarError {
  readonly code = "EXTENSION_REJECTED" as const;
  constructor(readonly reason: string) {
    super(`Extension rejected: ${reason}`);
    this.name = "ExtensionValidationError";
  }
}

export interface ValidatedExtensionManifest {
  readonly manifestVersion: 3;
  readonly name: string;
  readonly version: string;
  readonly permissions: readonly string[];
  readonly optionalPermissions: readonly string[];
  readonly hostPermissions: readonly string[];
}

export interface ExtensionRecord {
  readonly extensionId: string;
  readonly name: string;
  readonly version: string;
  readonly manifestVersion: 3;
  readonly permissions: readonly string[];
  readonly optionalPermissions: readonly string[];
  readonly hostPermissions: readonly string[];
  readonly bytes: number;
  readonly unpackedBytes: number;
  readonly fileCount: number;
  readonly sha256: string;
  readonly uploadedAtMs: number;
}

export interface ListExtensionsReply {
  readonly extensions: readonly ExtensionRecord[];
}

export interface ValidatedExtensionArchive {
  readonly manifest: ValidatedExtensionManifest;
  readonly files: readonly ZipFileEntry[];
  readonly bytes: number;
  readonly unpackedBytes: number;
  readonly fileCount: number;
  readonly sha256: string;
}

function hasControl(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function readPermissionList(raw: unknown, field: string): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new ExtensionValidationError(`invalid_${field}`);
  if (raw.length > 128) throw new ExtensionValidationError(`too_many_${field}`);
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || item.length === 0 || item.length > 256 || hasControl(item)) {
      throw new ExtensionValidationError(`invalid_${field}`);
    }
    if (BLOCKED_EXTENSION_PERMISSIONS.has(item)) {
      throw new ExtensionValidationError(`blocked_permission:${item}`);
    }
    out.push(item);
  }
  return out;
}

function validateCsp(raw: unknown): void {
  if (raw === undefined) return;
  if (!isPlainRecord(raw)) throw new ExtensionValidationError("invalid_content_security_policy");
  for (const [k, v] of Object.entries(raw)) {
    if (POLLUTING_KEYS.has(k) || typeof v !== "string") {
      throw new ExtensionValidationError("invalid_content_security_policy");
    }
    const lower = v.toLowerCase();
    if (
      lower.includes("'unsafe-eval'") ||
      lower.includes("'unsafe-inline'") ||
      lower.includes("http://") ||
      lower.includes("https://")
    ) {
      throw new ExtensionValidationError("unsafe_content_security_policy");
    }
  }
}

function assertFileExists(relPath: string, fileSet: ReadonlySet<string>, field: string): void {
  let clean: string;
  try {
    clean = normalizeZipPath(relPath.replace(/^\.\//, ""));
  } catch {
    throw new ExtensionValidationError(`invalid_${field}_path`);
  }
  if (!fileSet.has(clean)) throw new ExtensionValidationError(`missing_${field}_file:${clean}`);
}

function validateReferencedFiles(manifest: Record<string, unknown>, fileSet: ReadonlySet<string>): void {
  if (manifest.background !== undefined) {
    if (!isPlainRecord(manifest.background)) throw new ExtensionValidationError("invalid_background");
    if ("scripts" in manifest.background || "page" in manifest.background) {
      throw new ExtensionValidationError("mv2_background_unsupported");
    }
    const sw = manifest.background.service_worker;
    if (sw !== undefined) {
      if (typeof sw !== "string" || sw.length === 0) {
        throw new ExtensionValidationError("invalid_service_worker");
      }
      assertFileExists(sw, fileSet, "service_worker");
    }
  }
  if (manifest.content_scripts !== undefined) {
    if (!Array.isArray(manifest.content_scripts) || manifest.content_scripts.length > 64) {
      throw new ExtensionValidationError("invalid_content_scripts");
    }
    for (const cs of manifest.content_scripts) {
      if (!isPlainRecord(cs)) throw new ExtensionValidationError("invalid_content_scripts");
      for (const listKey of ["js", "css"] as const) {
        const list = cs[listKey];
        if (list === undefined) continue;
        if (!Array.isArray(list)) throw new ExtensionValidationError("invalid_content_scripts");
        for (const item of list) {
          if (typeof item !== "string" || item.length === 0) {
            throw new ExtensionValidationError("invalid_content_scripts");
          }
          assertFileExists(item, fileSet, `content_script_${listKey}`);
        }
      }
    }
  }
}

/** Validates an extension `manifest.json` against Belljar's confined Manifest V3 policy. */
export function validateExtensionManifest(
  rawJson: Uint8Array | string,
  filePaths?: ReadonlySet<string>,
): ValidatedExtensionManifest {
  const text =
    typeof rawJson === "string" ? rawJson : new TextDecoder("utf-8", { fatal: true }).decode(rawJson);
  if (Buffer.byteLength(text, "utf8") > MAX_EXTENSION_MANIFEST_BYTES) {
    throw new ExtensionValidationError("manifest_too_large");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ExtensionValidationError("invalid_manifest_json");
  }
  if (!isPlainRecord(parsed)) throw new ExtensionValidationError("invalid_manifest_json");
  for (const key of Object.keys(parsed)) {
    if (POLLUTING_KEYS.has(key)) throw new ExtensionValidationError("forbidden_manifest_key");
    if (BLOCKED_MANIFEST_FIELDS.has(key)) {
      throw new ExtensionValidationError(`forbidden_manifest_field:${key}`);
    }
  }
  if (parsed.manifest_version !== 3) throw new ExtensionValidationError("unsupported_manifest_version");
  if (
    typeof parsed.name !== "string" ||
    parsed.name.trim().length === 0 ||
    parsed.name.length > 128 ||
    hasControl(parsed.name)
  ) {
    throw new ExtensionValidationError("invalid_manifest_name");
  }
  if (typeof parsed.version !== "string" || !VERSION_RE.test(parsed.version) || parsed.version.length > 64) {
    throw new ExtensionValidationError("invalid_manifest_version_string");
  }
  if (parsed.incognito === "not_allowed") {
    throw new ExtensionValidationError("incognito_not_allowed");
  }
  validateCsp(parsed.content_security_policy);
  const permissions = readPermissionList(parsed.permissions, "permissions");
  const optionalPermissions = readPermissionList(parsed.optional_permissions, "optional_permissions");
  const hostPermissions = readPermissionList(parsed.host_permissions, "host_permissions");
  if (filePaths) validateReferencedFiles(parsed, filePaths);

  return {
    manifestVersion: 3,
    name: parsed.name.trim(),
    version: parsed.version,
    permissions,
    optionalPermissions,
    hostPermissions,
  };
}

/** Strips a single uniform top-level directory if `manifest.json` sits one level deep inside the zip. */
function stripSingleWrapperDir(entries: readonly ZipFileEntry[]): ZipFileEntry[] {
  if (entries.some((e) => e.path === "manifest.json")) return [...entries];
  const firstSlash = entries[0]?.path.indexOf("/") ?? -1;
  if (firstSlash <= 0) return [...entries];
  const prefix = entries[0]?.path.slice(0, firstSlash + 1) ?? "";
  if (!entries.every((e) => e.path.startsWith(prefix) && e.path.length > prefix.length)) {
    return [...entries];
  }
  return entries.map((e) => ({ path: e.path.slice(prefix.length), data: e.data }));
}

/** Unpacks and validates a `.zip` Chrome extension archive against size, zip-slip, CRC-32, and MV3 rules. */
export function validateExtensionZip(zipBytes: Uint8Array): ValidatedExtensionArchive {
  const rawEntries = parseZipEntries(zipBytes, {
    maxArchiveBytes: MAX_EXTENSION_ZIP_BYTES,
    maxUncompressedBytes: MAX_EXTENSION_UNPACKED_BYTES,
    maxEntries: MAX_EXTENSION_FILES,
  });
  if (rawEntries.length === 0) throw new ExtensionValidationError("empty_extension_archive");
  const files = stripSingleWrapperDir(rawEntries);
  const manifestEntry = files.find((f) => f.path === "manifest.json");
  if (!manifestEntry) throw new ExtensionValidationError("missing_manifest_json");

  const fileSet = new Set(files.map((f) => f.path));
  const manifest = validateExtensionManifest(manifestEntry.data, fileSet);
  let unpackedBytes = 0;
  for (const f of files) unpackedBytes += f.data.byteLength;

  return {
    manifest,
    files,
    bytes: zipBytes.byteLength,
    unpackedBytes,
    fileCount: files.length,
    sha256: sha256Hex(zipBytes),
  };
}
