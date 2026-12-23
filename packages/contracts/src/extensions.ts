// SPDX-License-Identifier: Apache-2.0
// What a Chrome extension may be here: Manifest V3, and nothing that reaches around the egress broker, the
// debugger or the host. The same check runs before an upload, on the server, and before unpacking.
import { createHash } from "node:crypto";
import { BelljarError } from "./errors.ts";
import {
  type Check,
  decode,
  isPlainObject,
  list,
  map,
  object,
  oneOf,
  record,
  refuse,
  text,
} from "./shape.ts";
import { unzip, type ZipFile } from "./zip.ts";

export const MAX_EXTENSION_ZIP_BYTES = 10 * 1024 * 1024;
export const MAX_EXTENSION_UNPACKED_BYTES = 25 * 1024 * 1024;
export const MAX_EXTENSION_FILES = 512;
export const MAX_EXTENSIONS_PER_LEASE = 8;
export const MAX_EXTENSIONS_PER_PRINCIPAL = 64;

const BLOCKED_PERMISSIONS = new Set([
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
const BLOCKED_FIELDS = [
  "update_url",
  "nacl_modules",
  "plugins",
  "chrome_settings_overrides",
  "chrome_url_overrides",
  "devtools_page",
  "externally_connectable",
  "file_system_provider_capabilities",
  "sandbox",
];

/** `reason` starting with a policy word means the extension is understood and not allowed. */
export class ExtensionValidationError extends BelljarError {
  readonly code = "EXTENSION_REJECTED" as const;
  constructor(readonly reason: string) {
    super(`Extension rejected: ${reason}`);
    this.name = "ExtensionValidationError";
  }
  get isForbidden(): boolean {
    return /^(blocked_permission|forbidden_|unsafe_)/.test(this.reason);
  }
}

const line = (max: number) => text(max, /^\P{Cc}+$/u);
const permissions = list(
  map(line(256), (name) => (BLOCKED_PERMISSIONS.has(name) ? refuse(`blocked_permission:${name}`) : name)),
  128,
);
/** Web pages only: no `<all_urls>`, `file://` or `chrome://`. */
const matches = list(
  map(line(512), (pattern) =>
    /^(?:https?|\*):\/\/[^/\s]+\/.*$/i.test(pattern) ? pattern : refuse(`forbidden_match_pattern:${pattern}`),
  ),
  128,
);
const CSP_SOURCE =
  /^'(?:self|none|sha(?:256|384|512)-[A-Za-z0-9+/=_-]{16,128}|nonce-[A-Za-z0-9+/=_-]{8,128})'$/i;
const csp = object({
  extension_pages: map(line(4096), (policy) => {
    for (const directive of policy.split(";")) {
      const [name, ...sources] = directive.trim().split(/\s+/);
      if (!name) continue;
      const isBare = /^(upgrade-insecure-requests|block-all-mixed-content)$/i.test(name);
      if (sources.length ? !sources.every((source) => CSP_SOURCE.test(source)) : !isBare)
        refuse("unsafe_content_security_policy");
    }
    return policy;
  }),
});
const paths = list(line(512), 512);

interface Manifest {
  manifest_version: 3;
  name: string;
  version: string;
  permissions?: string[];
  optional_permissions?: string[];
  host_permissions?: string[];
  optional_host_permissions?: string[];
  content_scripts?: { js?: string[]; css?: string[] }[];
  background?: { service_worker?: string };
}
const kept = { unknown: "keep" } as const;
const manifest: Check<Manifest> = object<Manifest & Record<string, unknown>>(
  {
    ...Object.fromEntries(
      BLOCKED_FIELDS.map((field) => [field, () => refuse(`forbidden_manifest_field:${field}`)]),
    ),
    manifest_version: (raw: unknown) => (raw === 3 ? raw : refuse("unsupported_manifest_version")),
    name: map(line(128), (name) => name.trim() || undefined),
    version: text(64, /^\d+(?:\.\d+){0,3}$/),
    incognito: (raw: unknown) => (raw === "spanning" ? raw : refuse("unsupported_incognito_mode")),
    content_security_policy: csp,
    permissions,
    optional_permissions: permissions,
    host_permissions: matches,
    optional_host_permissions: matches,
    content_scripts: list(
      object<{
        matches: string[];
        exclude_matches?: string[];
        world?: string;
        js?: string[];
        css?: string[];
      }>(
        { matches, exclude_matches: matches, world: oneOf("ISOLATED", "MAIN"), js: paths, css: paths },
        { ...kept, name: "content_scripts", required: ["matches"] },
      ),
      64,
    ),
    web_accessible_resources: list(object({ matches, resources: paths }, kept), 64),
    background: object(
      {
        service_worker: line(512),
        scripts: () => refuse("mv2_background_unsupported"),
        page: () => refuse("mv2_background_unsupported"),
      },
      kept,
    ),
  } as never,
  { ...kept, name: "manifest", required: ["manifest_version", "name", "version"] },
);

/** What an upload answers and a listing shows. */
export interface ExtensionRecord {
  readonly extensionId: string;
  readonly name: string;
  readonly version: string;
  readonly manifestVersion: 3;
  readonly permissions: readonly string[];
  readonly optionalPermissions: readonly string[];
  readonly hostPermissions: readonly string[];
  readonly optionalHostPermissions: readonly string[];
  readonly bytes: number;
  readonly unpackedBytes: number;
  readonly fileCount: number;
  readonly sha256: string;
  readonly uploadedAtMs: number;
}
export interface ListExtensionsReply {
  readonly extensions: readonly ExtensionRecord[];
}
export interface CheckedExtension extends Omit<ExtensionRecord, "extensionId" | "uploadedAtMs"> {
  /** `manifest.json` is written anew from what was checked, so Chrome cannot read it differently. */
  readonly files: readonly ZipFile[];
}

/** Every file path the manifest names. */
function namedFiles(checked: Manifest & Record<string, unknown>): string[] {
  const at = (field: string, key: string) => {
    const value = checked[field];
    return isPlainObject(value) ? value[key] : undefined;
  };
  const rules = at("declarative_net_request", "rule_resources");
  const named = [
    at("background", "service_worker"),
    at("action", "default_popup"),
    checked.options_page,
    at("options_ui", "page"),
    at("side_panel", "default_path"),
    ...Object.values(record(checked.icons) ?? {}),
    ...(Array.isArray(rules) ? rules : []).map((rule) => record(rule)?.path),
    ...(checked.content_scripts ?? []).flatMap(({ js = [], css = [] }) => [...js, ...css]),
  ];
  return named.filter((path) => typeof path === "string").map((path) => path.replace(/^\.?\//, ""));
}

/** Unpacks an extension and refuses whatever this browser must not run. */
export function checkExtension(archive: Uint8Array): CheckedExtension {
  if (archive.byteLength > MAX_EXTENSION_ZIP_BYTES) throw new ExtensionValidationError("extension_too_large");
  let files = unzip(archive, { maxFiles: MAX_EXTENSION_FILES, maxBytes: MAX_EXTENSION_UNPACKED_BYTES });
  // Zipping the folder instead of its contents is a common way to pack one.
  const folder = files[0]?.path.split("/", 1)[0];
  if (files.every((file) => file.path.startsWith(`${folder}/`)))
    files = files.map((file) => ({ ...file, path: file.path.slice(`${folder}/`.length) }));
  const source = files.find((file) => file.path === "manifest.json");
  if (!source) throw new ExtensionValidationError("missing_manifest_json");
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(source.data));
  } catch {
    throw new ExtensionValidationError("invalid_manifest_json");
  }
  const checked = decode(manifest, raw, "invalid_manifest_json");
  if (!checked.ok) throw new ExtensionValidationError(checked.reason);
  const { value } = checked;
  const missing = namedFiles(value as never).find((path) => !files.some((file) => file.path === path));
  if (missing) throw new ExtensionValidationError(`missing_file:${missing}`);
  const written = { path: source.path, data: Buffer.from(JSON.stringify(value)) };
  return {
    name: value.name,
    version: value.version,
    manifestVersion: 3,
    permissions: value.permissions ?? [],
    optionalPermissions: value.optional_permissions ?? [],
    hostPermissions: value.host_permissions ?? [],
    optionalHostPermissions: value.optional_host_permissions ?? [],
    bytes: archive.byteLength,
    unpackedBytes: files.reduce((total, file) => total + file.data.byteLength, 0),
    fileCount: files.length,
    sha256: createHash("sha256").update(archive).digest("hex"),
    files: files.map((file) => (file === source ? written : file)),
  };
}
