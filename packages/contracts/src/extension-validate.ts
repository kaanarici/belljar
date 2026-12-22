// SPDX-License-Identifier: Apache-2.0
// Confined Manifest V3 Chrome extension manifest validator and archive validator.

import {
  assertUniqueJsonKeys,
  BLOCKED_EXTENSION_PERMISSIONS,
  BLOCKED_MANIFEST_FIELDS,
  ExtensionValidationError,
  hasControlChar,
  isForbiddenExtensionReason,
  POLLUTING_MANIFEST_KEYS,
  readMatchPatternList,
  validateCsp,
} from "./extension-policy.ts";
import { sha256Hex } from "./s3-sigv4.ts";
import { isPlainObject } from "./shape.ts";
import { normalizeZipPath, parseZipEntries, type ZipFileEntry } from "./zip.ts";

export {
  BLOCKED_EXTENSION_PERMISSIONS,
  BLOCKED_MANIFEST_FIELDS,
  ExtensionValidationError,
  isForbiddenExtensionReason,
};

export const MAX_EXTENSION_ZIP_BYTES = 10 * 1024 * 1024;
export const MAX_EXTENSION_UNPACKED_BYTES = 25 * 1024 * 1024;
export const MAX_EXTENSION_FILES = 512;
export const MAX_EXTENSIONS_PER_LEASE = 8;
export const MAX_EXTENSIONS_PER_PRINCIPAL = 64;
export const MAX_EXTENSION_MANIFEST_BYTES = 256 * 1024;

const VERSION_RE = /^\d+(?:\.\d+){0,3}$/;

export interface ValidatedExtensionManifest {
  readonly manifestVersion: 3;
  readonly name: string;
  readonly version: string;
  readonly permissions: readonly string[];
  readonly optionalPermissions: readonly string[];
  readonly hostPermissions: readonly string[];
  readonly optionalHostPermissions: readonly string[];
}

export interface ExtensionRecord {
  readonly extensionId: string;
  readonly name: string;
  readonly version: string;
  readonly manifestVersion: 3;
  readonly permissions: readonly string[];
  readonly optionalPermissions: readonly string[];
  readonly hostPermissions: readonly string[];
  readonly optionalHostPermissions?: readonly string[];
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

function readPermissionList(raw: unknown, field: string): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new ExtensionValidationError(`invalid_${field}`);
  if (raw.length > 128) throw new ExtensionValidationError(`too_many_${field}`);
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || item.length === 0 || item.length > 256 || hasControlChar(item)) {
      throw new ExtensionValidationError(`invalid_${field}`);
    }
    if (BLOCKED_EXTENSION_PERMISSIONS.has(item)) {
      throw new ExtensionValidationError(`blocked_permission:${item}`);
    }
    out.push(item);
  }
  return out;
}

function assertFileExists(relPath: string, fileSet: ReadonlySet<string>, field: string): void {
  const trimmed = relPath.startsWith("./")
    ? relPath.slice(2)
    : relPath.startsWith("/")
      ? relPath.slice(1)
      : relPath;
  let clean: string;
  try {
    clean = normalizeZipPath(trimmed);
  } catch {
    throw new ExtensionValidationError(`invalid_${field}_path`);
  }
  if (!fileSet.has(clean)) throw new ExtensionValidationError(`missing_${field}_file:${clean}`);
}

function validateContentScripts(raw: unknown, fileSet?: ReadonlySet<string>): void {
  if (raw === undefined) return;
  if (!Array.isArray(raw) || raw.length > 64) throw new ExtensionValidationError("invalid_content_scripts");
  for (const cs of raw) {
    if (!isPlainObject(cs)) throw new ExtensionValidationError("invalid_content_scripts");
    readMatchPatternList(cs.matches, "content_scripts_matches", true);
    readMatchPatternList(cs.exclude_matches, "content_scripts_exclude_matches", false);
    if (cs.world !== undefined && cs.world !== "ISOLATED" && cs.world !== "MAIN") {
      throw new ExtensionValidationError("invalid_content_scripts");
    }
    for (const listKey of ["js", "css"] as const) {
      const list = cs[listKey];
      if (list === undefined) continue;
      if (!Array.isArray(list)) throw new ExtensionValidationError("invalid_content_scripts");
      for (const item of list) {
        if (typeof item !== "string" || item.length === 0) {
          throw new ExtensionValidationError("invalid_content_scripts");
        }
        if (fileSet) assertFileExists(item, fileSet, `content_script_${listKey}`);
      }
    }
  }
}

function validateWebAccessibleResources(raw: unknown): void {
  if (raw === undefined) return;
  if (!Array.isArray(raw) || raw.length > 64) {
    throw new ExtensionValidationError("invalid_web_accessible_resources");
  }
  for (const entry of raw) {
    if (!isPlainObject(entry)) throw new ExtensionValidationError("invalid_web_accessible_resources");
    if (entry.matches !== undefined) {
      readMatchPatternList(entry.matches, "web_accessible_resources_matches", false);
    }
    if (entry.resources !== undefined) {
      if (!Array.isArray(entry.resources) || entry.resources.length > 128) {
        throw new ExtensionValidationError("invalid_web_accessible_resources");
      }
      for (const res of entry.resources) {
        if (typeof res !== "string" || res.length === 0 || hasControlChar(res) || res.includes("..")) {
          throw new ExtensionValidationError("invalid_web_accessible_resources");
        }
      }
    }
  }
}

function validateReferencedFiles(manifest: Record<string, unknown>, fileSet: ReadonlySet<string>): void {
  if (manifest.background !== undefined) {
    if (!isPlainObject(manifest.background)) throw new ExtensionValidationError("invalid_background");
    if ("scripts" in manifest.background || "page" in manifest.background) {
      throw new ExtensionValidationError("mv2_background_unsupported");
    }
    const sw = manifest.background.service_worker;
    if (sw !== undefined) {
      if (typeof sw !== "string" || sw.length === 0)
        throw new ExtensionValidationError("invalid_service_worker");
      assertFileExists(sw, fileSet, "service_worker");
    }
  }
  if (manifest.action !== undefined) {
    if (!isPlainObject(manifest.action)) throw new ExtensionValidationError("invalid_action");
    if (manifest.action.default_popup !== undefined) {
      if (typeof manifest.action.default_popup !== "string" || !manifest.action.default_popup) {
        throw new ExtensionValidationError("invalid_action");
      }
      assertFileExists(manifest.action.default_popup, fileSet, "action_popup");
    }
  }
  if (manifest.options_page !== undefined) {
    if (typeof manifest.options_page !== "string" || !manifest.options_page) {
      throw new ExtensionValidationError("invalid_options_page");
    }
    assertFileExists(manifest.options_page, fileSet, "options_page");
  }
  if (manifest.options_ui !== undefined) {
    if (!isPlainObject(manifest.options_ui) || typeof manifest.options_ui.page !== "string") {
      throw new ExtensionValidationError("invalid_options_ui");
    }
    assertFileExists(manifest.options_ui.page, fileSet, "options_ui");
  }
  if (manifest.side_panel !== undefined) {
    if (!isPlainObject(manifest.side_panel) || typeof manifest.side_panel.default_path !== "string") {
      throw new ExtensionValidationError("invalid_side_panel");
    }
    assertFileExists(manifest.side_panel.default_path, fileSet, "side_panel");
  }
  if (manifest.declarative_net_request !== undefined) {
    if (!isPlainObject(manifest.declarative_net_request)) {
      throw new ExtensionValidationError("invalid_declarative_net_request");
    }
    const resources = manifest.declarative_net_request.rule_resources;
    if (!Array.isArray(resources) || resources.length > 32) {
      throw new ExtensionValidationError("invalid_declarative_net_request");
    }
    for (const rule of resources) {
      if (!isPlainObject(rule) || typeof rule.path !== "string" || !rule.path) {
        throw new ExtensionValidationError("invalid_declarative_net_request");
      }
      assertFileExists(rule.path, fileSet, "declarative_net_request_rule");
    }
  }
  if (manifest.icons !== undefined) {
    if (!isPlainObject(manifest.icons)) throw new ExtensionValidationError("invalid_icons");
    for (const iconPath of Object.values(manifest.icons)) {
      if (typeof iconPath !== "string" || !iconPath) throw new ExtensionValidationError("invalid_icons");
      assertFileExists(iconPath, fileSet, "icon");
    }
  }
}

/** Validates an extension `manifest.json` against Belljar's confined Manifest V3 policy. */
export function validateExtensionManifest(
  rawJson: Uint8Array | string,
  filePaths?: ReadonlySet<string>,
): ValidatedExtensionManifest {
  let text: string;
  if (typeof rawJson === "string") {
    if (Buffer.byteLength(rawJson, "utf8") > MAX_EXTENSION_MANIFEST_BYTES) {
      throw new ExtensionValidationError("manifest_too_large");
    }
    text = rawJson;
  } else {
    if (rawJson.byteLength > MAX_EXTENSION_MANIFEST_BYTES) {
      throw new ExtensionValidationError("manifest_too_large");
    }
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(rawJson);
    } catch {
      throw new ExtensionValidationError("invalid_manifest_json");
    }
  }
  assertUniqueJsonKeys(text);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ExtensionValidationError("invalid_manifest_json");
  }
  if (!isPlainObject(parsed)) throw new ExtensionValidationError("invalid_manifest_json");
  for (const key of Object.keys(parsed)) {
    if (POLLUTING_MANIFEST_KEYS.has(key)) throw new ExtensionValidationError("forbidden_manifest_key");
    if (BLOCKED_MANIFEST_FIELDS.has(key)) {
      throw new ExtensionValidationError(`forbidden_manifest_field:${key}`);
    }
  }
  if (parsed.manifest_version !== 3) throw new ExtensionValidationError("unsupported_manifest_version");
  if (
    typeof parsed.name !== "string" ||
    parsed.name.trim().length === 0 ||
    parsed.name.length > 128 ||
    hasControlChar(parsed.name)
  ) {
    throw new ExtensionValidationError("invalid_manifest_name");
  }
  if (typeof parsed.version !== "string" || !VERSION_RE.test(parsed.version) || parsed.version.length > 64) {
    throw new ExtensionValidationError("invalid_manifest_version_string");
  }
  if (parsed.incognito === "not_allowed") {
    throw new ExtensionValidationError("incognito_not_allowed");
  }
  if (parsed.incognito !== undefined && parsed.incognito !== "spanning") {
    throw new ExtensionValidationError("unsupported_incognito_mode");
  }
  validateCsp(parsed.content_security_policy);
  const permissions = readPermissionList(parsed.permissions, "permissions");
  const optionalPermissions = readPermissionList(parsed.optional_permissions, "optional_permissions");
  const hostPermissions = readMatchPatternList(parsed.host_permissions, "host_permissions");
  const optionalHostPermissions = readMatchPatternList(
    parsed.optional_host_permissions,
    "optional_host_permissions",
  );
  validateContentScripts(parsed.content_scripts, filePaths);
  validateWebAccessibleResources(parsed.web_accessible_resources);
  if (filePaths) validateReferencedFiles(parsed, filePaths);

  return {
    manifestVersion: 3,
    name: parsed.name.trim(),
    version: parsed.version,
    permissions,
    optionalPermissions,
    hostPermissions,
    optionalHostPermissions,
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
