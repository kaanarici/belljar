// SPDX-License-Identifier: Apache-2.0
// `@belljar/contracts/extensions`: curated subpath barrel for confined Manifest V3 Chrome extensions.
export {
  extensionMetaKey,
  extensionsPrefix,
  extensionZipKey,
  isValidExtensionId,
} from "./artifact-types.ts";
export {
  deleteExtension,
  type ExtensionAuditEvent,
  type ExtensionAuditHook,
  type ExtensionAuditInfo,
  type ExtensionDeniedHook,
  type ExtensionDeniedInfo,
  getExtensionRecord,
  listExtensions,
  serveExtensionRoute,
} from "./extension-http.ts";
export {
  BLOCKED_EXTENSION_PERMISSIONS,
  BLOCKED_MANIFEST_FIELDS,
  type ExtensionRecord,
  ExtensionValidationError,
  isForbiddenExtensionReason,
  type ListExtensionsReply,
  MAX_EXTENSION_FILES,
  MAX_EXTENSION_MANIFEST_BYTES,
  MAX_EXTENSION_UNPACKED_BYTES,
  MAX_EXTENSION_ZIP_BYTES,
  MAX_EXTENSIONS_PER_LEASE,
  MAX_EXTENSIONS_PER_PRINCIPAL,
  type ValidatedExtensionArchive,
  type ValidatedExtensionManifest,
  validateExtensionManifest,
  validateExtensionZip,
} from "./extension-validate.ts";
export {
  crc32,
  normalizeZipPath,
  packZipEntries,
  parseZipEntries,
  ZipError,
  type ZipFileEntry,
  type ZipLimits,
} from "./zip.ts";
