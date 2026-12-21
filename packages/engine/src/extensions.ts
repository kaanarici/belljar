// SPDX-License-Identifier: Apache-2.0
// Stages confined Manifest V3 extensions as immutable validated snapshots and loads them over CDP.
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  ExtensionValidationError,
  MAX_EXTENSION_FILES,
  MAX_EXTENSION_UNPACKED_BYTES,
  MAX_EXTENSION_ZIP_BYTES,
  MAX_EXTENSIONS_PER_LEASE,
  packZipEntries,
  type ValidatedExtensionManifest,
  validateExtensionZip,
  type ZipFileEntry,
} from "@belljar/contracts/extensions";
import type { CdpSendOptions, QuietCdpClient } from "./cdp.ts";

export interface StagedExtension {
  readonly dir: string;
  readonly manifest: ValidatedExtensionManifest;
  cleanup(): void;
}

const MAX_EXTENSION_DIR_DEPTH = 16;

function hasUnsafeChars(name: string): boolean {
  for (let i = 0; i < name.length; i++) {
    const code = name.charCodeAt(i);
    if (code < 0x20 || code === 0x7f || name[i] === "\\") return true;
  }
  return false;
}

/** Writes a validated extension zip into a fresh private `$TMPDIR/belljar-ext-*` directory. */
export function stageExtensionZipBytes(zipBytes: Uint8Array): StagedExtension {
  const archive = validateExtensionZip(zipBytes);
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "belljar-ext-")));
  try {
    for (const file of archive.files) {
      const target = resolve(dir, file.path);
      if (!target.startsWith(dir + sep)) throw new ExtensionValidationError("path_escapes_root");
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      writeFileSync(target, file.data, { mode: 0o600, flag: "wx" });
    }
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  return {
    dir,
    manifest: archive.manifest,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function readRegularFileNoFollow(path: string, expectedSize: number): Uint8Array {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size !== expectedSize) {
      throw new ExtensionValidationError("extension_file_changed_while_packing");
    }
    const buf = new Uint8Array(st.size);
    let offset = 0;
    while (offset < buf.byteLength) {
      const n = readSync(fd, buf, offset, buf.byteLength - offset, offset);
      if (n === 0) throw new ExtensionValidationError("extension_file_changed_while_packing");
      offset += n;
    }
    return buf;
  } finally {
    closeSync(fd);
  }
}

/**
 * Packs an unpacked extension directory into a validated zip. Refuses symlinks, special files, unsafe names,
 * and anything over the file-count or unpacked-byte limits. Dot-prefixed entries (`.git`, `.DS_Store`) are
 * left out of the snapshot, so nothing hidden is ever loaded.
 */
export function packExtensionDir(dirPath: string): Uint8Array<ArrayBuffer> {
  const root = resolve(dirPath);
  if (!lstatSync(root).isDirectory()) throw new ExtensionValidationError("extension_dir_not_directory");
  const entries: ZipFileEntry[] = [];
  let totalBytes = 0;
  const walk = (dir: string, depth: number): void => {
    if (depth > MAX_EXTENSION_DIR_DEPTH) throw new ExtensionValidationError("extension_dir_too_deep");
    for (const name of readdirSync(dir).sort()) {
      if (name.startsWith(".")) continue;
      if (hasUnsafeChars(name)) throw new ExtensionValidationError("unsafe_extension_file_name");
      const full = join(dir, name);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) throw new ExtensionValidationError("extension_symlink_refused");
      if (st.isDirectory()) {
        walk(full, depth + 1);
        continue;
      }
      if (!st.isFile()) throw new ExtensionValidationError("extension_special_file_refused");
      if (entries.length >= MAX_EXTENSION_FILES)
        throw new ExtensionValidationError("too_many_extension_files");
      totalBytes += st.size;
      if (totalBytes > MAX_EXTENSION_UNPACKED_BYTES) {
        throw new ExtensionValidationError("extension_unpacked_too_large");
      }
      const rel = relative(root, full).split(sep).join("/");
      entries.push({ path: rel, data: readRegularFileNoFollow(full, st.size) });
    }
  };
  walk(root, 0);
  const zip = packZipEntries(entries);
  validateExtensionZip(zip);
  return zip;
}

/** Stages raw zip bytes, a `.zip` file path, or an unpacked directory as an immutable validated snapshot. */
export function stageExtensionSource(source: string | Uint8Array): StagedExtension {
  if (typeof source !== "string") return stageExtensionZipBytes(source);
  const st = statSync(source);
  if (st.isDirectory()) return stageExtensionZipBytes(packExtensionDir(source));
  if (!st.isFile()) throw new ExtensionValidationError("extension_source_not_file_or_directory");
  if (st.size > MAX_EXTENSION_ZIP_BYTES) throw new ExtensionValidationError("extension_zip_too_large");
  return stageExtensionZipBytes(readFileSync(source));
}

export function assertExtensionDirCount(dirs: readonly string[]): void {
  if (dirs.length > MAX_EXTENSIONS_PER_LEASE) throw new ExtensionValidationError("too_many_extensions");
}

/** Loads staged extension directories into a Chrome launched with `enableExtensions: true`, one at a time. */
export async function loadConfinedExtensions(
  cdp: QuietCdpClient,
  dirs: readonly string[],
  sendOptions?: CdpSendOptions,
): Promise<readonly { readonly path: string; readonly chromeExtensionId: string }[]> {
  assertExtensionDirCount(dirs);
  const loaded: { readonly path: string; readonly chromeExtensionId: string }[] = [];
  for (const path of dirs) {
    if (typeof path !== "string" || !isAbsolute(path)) {
      throw new ExtensionValidationError("staged_extension_dir_not_absolute");
    }
    const reply = await cdp.send<{ id?: unknown }>(
      "Extensions.loadUnpacked",
      { path, enableInIncognito: true },
      sendOptions,
    );
    if (typeof reply.id !== "string" || reply.id.length === 0) {
      throw new Error(`Extensions.loadUnpacked returned no extension id for ${path}`);
    }
    loaded.push({ path, chromeExtensionId: reply.id });
  }
  return loaded;
}
