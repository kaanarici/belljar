// SPDX-License-Identifier: Apache-2.0
// Stages confined Manifest V3 extensions as immutable validated snapshots, sweeps dead-owner temp dirs, and loads them over CDP.
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  rmSync,
  type Stats,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { debuglog } from "node:util";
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

export const EXTENSION_TEMP_FORMAT = "belljar-ext-temp-v1";
const EXTENSION_TEMP_PREFIXES = ["belljar-ext-", "belljar-lease-ext-"] as const;
const OWNER_STAMP_FILE = ".owner";
const MAX_STAMP_BYTES = 512;
const MAX_EXTENSION_DIR_DEPTH = 16;
const O_DIRECTORY_FLAG = constants.O_DIRECTORY ?? 0;
const log = debuglog("belljar");

function hasUnsafeChars(name: string): boolean {
  for (let i = 0; i < name.length; i++) {
    const code = name.charCodeAt(i);
    if (code < 0x20 || code === 0x7f || name[i] === "\\") return true;
  }
  return false;
}

/** Writes private validated extension files inside a stamped `0700` wrapper dir (`<root>/.owner` + `<root>/ext/`). */
export function writeStampedExtensionTree(
  files: readonly ZipFileEntry[],
  prefix: (typeof EXTENSION_TEMP_PREFIXES)[number] = "belljar-ext-",
  baseDir = tmpdir(),
): { root: string; extDir: string; cleanup: () => void } {
  const root = realpathSync(mkdtempSync(join(baseDir, prefix)));
  const extDir = join(root, "ext");
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    try {
      rmSync(root, { recursive: true, force: true });
    } catch (error) {
      log("extensions: cleanup failed for %s: %s", root, String(error));
    }
  };
  try {
    chmodSync(root, 0o700);
    writeFileSync(
      join(root, OWNER_STAMP_FILE),
      JSON.stringify({ format: EXTENSION_TEMP_FORMAT, pid: process.pid }),
      { mode: 0o600, flag: "wx" },
    );
    mkdirSync(extDir, { mode: 0o700 });
    chmodSync(extDir, 0o700);
    for (const file of files) {
      const target = resolve(extDir, file.path);
      if (!target.startsWith(`${extDir}${sep}`)) throw new ExtensionValidationError("path_escapes_root");
      const targetDir = dirname(target);
      for (
        let cursor = extDir,
          i = 0,
          segs = targetDir === extDir ? [] : targetDir.slice(extDir.length + 1).split(sep);
        i < segs.length;
        i++
      ) {
        cursor = join(cursor, segs[i] as string);
        mkdirSync(cursor, { recursive: true, mode: 0o700 });
        chmodSync(cursor, 0o700);
      }
      writeFileSync(target, file.data, { mode: 0o600, flag: "wx" });
      chmodSync(target, 0o600);
    }
    return { root, extDir, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}

/** Writes a validated extension zip into a fresh stamped private `$TMPDIR/belljar-ext-*` directory. */
export function stageExtensionZipBytes(zipBytes: Uint8Array): StagedExtension {
  const archive = validateExtensionZip(zipBytes);
  const { extDir, cleanup } = writeStampedExtensionTree(archive.files, "belljar-ext-");
  return { dir: extDir, manifest: archive.manifest, cleanup };
}

function readBoundedRegularFileNoFollow(
  path: string,
  maxBytes: number,
  tooLargeReason: string,
  expectedSize?: number,
): Uint8Array {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ELOOP") throw new ExtensionValidationError("extension_symlink_refused");
    throw error;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new ExtensionValidationError("extension_special_file_refused");
    if (st.nlink > 1) throw new ExtensionValidationError("extension_hardlink_refused");
    if (st.size > maxBytes) throw new ExtensionValidationError(tooLargeReason);
    if (expectedSize !== undefined && st.size !== expectedSize) {
      throw new ExtensionValidationError("extension_file_changed_while_packing");
    }
    const buf = new Uint8Array(st.size);
    let offset = 0;
    while (offset < buf.byteLength) {
      const n = readSync(fd, buf, offset, buf.byteLength - offset, offset);
      if (n === 0) throw new ExtensionValidationError("extension_file_changed_while_packing");
      offset += n;
    }
    // Confirm the file did not grow past the validated size while reading.
    const probe = new Uint8Array(1);
    if (readSync(fd, probe, 0, 1, offset) > 0) {
      throw new ExtensionValidationError("extension_file_changed_while_packing");
    }
    return buf;
  } finally {
    closeSync(fd);
  }
}

/** Reads a `.zip` file path safely without following symlinks, refusing hardlinks and oversized files. */
export function readExtensionZipFile(filePath: string): Uint8Array<ArrayBuffer> {
  const bytes = readBoundedRegularFileNoFollow(filePath, MAX_EXTENSION_ZIP_BYTES, "extension_zip_too_large");
  return new Uint8Array(bytes);
}

function assertDirNoFollow(dirPath: string): void {
  let fd: number;
  try {
    fd = openSync(dirPath, constants.O_RDONLY | O_DIRECTORY_FLAG | constants.O_NOFOLLOW);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ELOOP") throw new ExtensionValidationError("extension_symlink_refused");
    if (code === "ENOTDIR") throw new ExtensionValidationError("extension_dir_not_directory");
    throw error;
  }
  try {
    if (!fstatSync(fd).isDirectory()) throw new ExtensionValidationError("extension_dir_not_directory");
  } finally {
    closeSync(fd);
  }
}

/**
 * Packs an unpacked extension directory into a validated zip. Refuses symlinks, hardlinks, special files,
 * unsafe names, and anything over the file-count or unpacked-byte limits. Dot-prefixed entries are skipped.
 */
export function packExtensionDir(dirPath: string): Uint8Array<ArrayBuffer> {
  const root = resolve(dirPath);
  assertDirNoFollow(root);
  const entries: ZipFileEntry[] = [];
  let totalBytes = 0;
  const walk = (dir: string, depth: number): void => {
    if (depth > MAX_EXTENSION_DIR_DEPTH) throw new ExtensionValidationError("extension_dir_too_deep");
    assertDirNoFollow(dir);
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
      if (st.nlink > 1) throw new ExtensionValidationError("extension_hardlink_refused");
      if (entries.length >= MAX_EXTENSION_FILES) {
        throw new ExtensionValidationError("too_many_extension_files");
      }
      totalBytes += st.size;
      if (totalBytes > MAX_EXTENSION_UNPACKED_BYTES) {
        throw new ExtensionValidationError("extension_unpacked_too_large");
      }
      const rel = relative(root, full).split(sep).join("/");
      entries.push({
        path: rel,
        data: readBoundedRegularFileNoFollow(
          full,
          MAX_EXTENSION_UNPACKED_BYTES,
          "extension_unpacked_too_large",
          st.size,
        ),
      });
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
  const st = lstatSync(source);
  if (st.isSymbolicLink()) throw new ExtensionValidationError("extension_symlink_refused");
  if (st.isDirectory()) return stageExtensionZipBytes(packExtensionDir(source));
  if (!st.isFile()) throw new ExtensionValidationError("extension_source_not_file_or_directory");
  return stageExtensionZipBytes(readExtensionZipFile(source));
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

function ownerAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function ownDir(dir: string, uid: number | undefined): Stats | undefined {
  const st = lstatSync(dir, { throwIfNoEntry: false });
  return st?.isDirectory() && (uid === undefined || st.uid === uid) ? st : undefined;
}

function readOwnerStamp(dir: string, uid: number | undefined): { text: string; pid: number } | undefined {
  let fd: number;
  try {
    fd = openSync(
      join(dir, OWNER_STAMP_FILE),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch {
    return undefined;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > MAX_STAMP_BYTES || (uid !== undefined && st.uid !== uid)) return undefined;
    const buf = Buffer.alloc(st.size);
    const text = buf.subarray(0, readSync(fd, buf, 0, st.size, 0)).toString("utf8");
    const parsed = JSON.parse(text) as { format?: unknown; pid?: unknown };
    if (
      parsed.format !== EXTENSION_TEMP_FORMAT ||
      typeof parsed.pid !== "number" ||
      !Number.isSafeInteger(parsed.pid) ||
      parsed.pid <= 0
    ) {
      return undefined;
    }
    return { text, pid: parsed.pid };
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

/** Boot-time reclaim of stamped extension temp dirs whose owner process is gone (never deletes unstamped dirs). */
export function sweepStaleExtensionDirs(baseDir = tmpdir(), isAlive = ownerAlive): number {
  let names: string[];
  try {
    if (!lstatSync(baseDir).isDirectory()) return 0;
    names = readdirSync(baseDir);
  } catch (error) {
    log("extensions: sweep cannot read %s: %s", baseDir, String(error));
    return 0;
  }
  const uid = process.getuid?.();
  let removed = 0;
  for (const name of names) {
    if (!EXTENSION_TEMP_PREFIXES.some((p) => name.startsWith(p))) continue;
    const dir = join(baseDir, name);
    try {
      const before = ownDir(dir, uid);
      const stamp = before && readOwnerStamp(dir, uid);
      if (!before || !stamp || isAlive(stamp.pid)) continue;
      const now = ownDir(dir, uid);
      if (!now || now.dev !== before.dev || now.ino !== before.ino) continue;
      if (readOwnerStamp(dir, uid)?.text !== stamp.text) continue;
      rmSync(dir, { recursive: true });
      removed++;
    } catch (error) {
      log("extensions: sweep skipped %s: %s", name, String(error));
    }
  }
  return removed;
}
