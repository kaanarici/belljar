// SPDX-License-Identifier: Apache-2.0
// Pure policy primitives for confined MV3 manifests: unique-key JSON check, match patterns, and CSP validation.
import { BelljarError } from "./errors.ts";

/** Permissions that could bypass HostEgressBroker, Quiet CDP, host disk/process isolation, or WebRTC rules. */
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
  "downloads",
  "downloads.open",
  "offscreen",
  "unlimitedStorage",
]);

/** Manifest keys refused to prevent self-updating code, native plugins, web-to-SW channels, or overrides. */
export const BLOCKED_MANIFEST_FIELDS: ReadonlySet<string> = new Set([
  "update_url",
  "nacl_modules",
  "plugins",
  "chrome_settings_overrides",
  "chrome_url_overrides",
  "devtools_page",
  "externally_connectable",
  "file_system_provider_capabilities",
  "sandbox",
]);

/** Only http/https/* web match patterns are allowed; `<all_urls>`, `file://`, `chrome://`, etc. are refused. */
const ALLOWED_MATCH_PATTERN_RE = /^(?:http|https|\*):\/\/[^/\s]+\/.*$/i;
const CSP_HASH_TOKEN_RE = /^'sha(?:256|384|512)-[A-Za-z0-9+/=_-]{16,128}'$/;
const CSP_NONCE_TOKEN_RE = /^'nonce-[A-Za-z0-9+/=_-]{8,128}'$/;
const CSP_DIRECTIVE_NAME_RE = /^[a-z][a-z0-9-]*$/;
const CSP_VALUELESS_DIRECTIVES = new Set(["upgrade-insecure-requests", "block-all-mixed-content"]);
export const POLLUTING_MANIFEST_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

export class ExtensionValidationError extends BelljarError {
  readonly code = "EXTENSION_REJECTED" as const;
  constructor(readonly reason: string) {
    super(`Extension rejected: ${reason}`);
    this.name = "ExtensionValidationError";
  }
}

export function isForbiddenExtensionReason(reason: string): boolean {
  return (
    reason.startsWith("blocked_permission:") ||
    reason.startsWith("forbidden_manifest_field:") ||
    reason.startsWith("forbidden_match_pattern:") ||
    reason === "unsafe_content_security_policy" ||
    reason === "extension_quota_exceeded"
  );
}

export function hasControlChar(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

export function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Strict single-pass JSON scanner rejecting duplicate keys inside any object (including unicode escapes). */
export function assertUniqueJsonKeys(text: string): void {
  let i = 0;
  const len = text.length;
  const skipWs = () => {
    while (i < len) {
      const c = text.charCodeAt(i);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) i++;
      else break;
    }
  };
  const readString = (): string => {
    const start = i;
    i++;
    while (i < len) {
      const ch = text[i];
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === '"') {
        i++;
        try {
          return JSON.parse(text.slice(start, i)) as string;
        } catch {
          throw new ExtensionValidationError("invalid_manifest_json");
        }
      }
      i++;
    }
    throw new ExtensionValidationError("invalid_manifest_json");
  };
  const walk = (depth: number): void => {
    if (depth > 64) throw new ExtensionValidationError("invalid_manifest_json");
    skipWs();
    if (i >= len) throw new ExtensionValidationError("invalid_manifest_json");
    const ch = text[i];
    if (ch === "{") {
      i++;
      const keys = new Set<string>();
      skipWs();
      if (text[i] === "}") {
        i++;
        return;
      }
      while (i < len) {
        skipWs();
        if (text[i] !== '"') throw new ExtensionValidationError("invalid_manifest_json");
        const key = readString();
        if (keys.has(key)) throw new ExtensionValidationError("duplicate_manifest_key");
        keys.add(key);
        skipWs();
        if (text[i] !== ":") throw new ExtensionValidationError("invalid_manifest_json");
        i++;
        walk(depth + 1);
        skipWs();
        if (text[i] === ",") {
          i++;
          continue;
        }
        if (text[i] === "}") {
          i++;
          return;
        }
        throw new ExtensionValidationError("invalid_manifest_json");
      }
      throw new ExtensionValidationError("invalid_manifest_json");
    }
    if (ch === "[") {
      i++;
      skipWs();
      if (text[i] === "]") {
        i++;
        return;
      }
      while (i < len) {
        walk(depth + 1);
        skipWs();
        if (text[i] === ",") {
          i++;
          continue;
        }
        if (text[i] === "]") {
          i++;
          return;
        }
        throw new ExtensionValidationError("invalid_manifest_json");
      }
      throw new ExtensionValidationError("invalid_manifest_json");
    }
    if (ch === '"') {
      readString();
      return;
    }
    while (i < len && !",]} \t\n\r".includes(text[i] ?? "")) i++;
  };
  walk(0);
}

/** Validates an extension URL match pattern; only `http://`, `https://`, and `*://` web patterns are allowed. */
export function validateMatchPattern(pattern: unknown, field: string): string {
  if (
    typeof pattern !== "string" ||
    pattern.length === 0 ||
    pattern.length > 512 ||
    hasControlChar(pattern)
  ) {
    throw new ExtensionValidationError(`invalid_${field}`);
  }
  if (!ALLOWED_MATCH_PATTERN_RE.test(pattern)) {
    throw new ExtensionValidationError(`forbidden_match_pattern:${pattern}`);
  }
  return pattern;
}

export function readMatchPatternList(raw: unknown, field: string, required = false): string[] {
  if (raw === undefined) {
    if (required) throw new ExtensionValidationError(`invalid_${field}`);
    return [];
  }
  if (!Array.isArray(raw) || raw.length > 128 || (required && raw.length === 0)) {
    throw new ExtensionValidationError(`invalid_${field}`);
  }
  return raw.map((item) => validateMatchPattern(item, field));
}

function isAllowedCspSource(token: string): boolean {
  const lower = token.toLowerCase();
  if (lower === "'self'" || lower === "'none'") return true;
  return CSP_HASH_TOKEN_RE.test(token) || CSP_NONCE_TOKEN_RE.test(token);
}

export function validateCsp(raw: unknown): void {
  if (raw === undefined) return;
  if (!isPlainRecord(raw)) throw new ExtensionValidationError("invalid_content_security_policy");
  for (const [k, v] of Object.entries(raw)) {
    if (
      POLLUTING_MANIFEST_KEYS.has(k) ||
      k !== "extension_pages" ||
      typeof v !== "string" ||
      hasControlChar(v)
    ) {
      throw new ExtensionValidationError("invalid_content_security_policy");
    }
    const directives = v
      .split(";")
      .map((d) => d.trim())
      .filter((d) => d.length > 0);
    if (directives.length === 0) throw new ExtensionValidationError("invalid_content_security_policy");
    for (const directive of directives) {
      const tokens = directive.split(/\s+/);
      const name = tokens[0]?.toLowerCase() ?? "";
      if (!CSP_DIRECTIVE_NAME_RE.test(name)) {
        throw new ExtensionValidationError("invalid_content_security_policy");
      }
      const sources = tokens.slice(1);
      if (sources.length === 0) {
        if (CSP_VALUELESS_DIRECTIVES.has(name)) continue;
        throw new ExtensionValidationError("unsafe_content_security_policy");
      }
      for (const source of sources) {
        if (!isAllowedCspSource(source)) {
          throw new ExtensionValidationError("unsafe_content_security_policy");
        }
      }
    }
  }
}
