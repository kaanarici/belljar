// SPDX-License-Identifier: Apache-2.0
// Packs an extension folder, unpacks a checked one for Chrome, and loads it.
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  type CheckedExtension,
  checkExtension,
  ExtensionValidationError,
  MAX_EXTENSION_FILES,
  MAX_EXTENSION_UNPACKED_BYTES,
  MAX_EXTENSION_ZIP_BYTES,
  type ZipFile,
  zip,
} from "@belljar/contracts";
import type { CdpSendOptions, QuietCdpClient } from "./cdp.ts";
import { createSessionDir } from "./session-dirs.ts";

/** A folder as the ZIP that daemons take. Links are refused, so nothing outside the folder is packed. */
export function packExtensionDir(dir: string): Uint8Array<ArrayBuffer> {
  const files: ZipFile[] = [];
  let bytes = 0;
  const walk = (folder: string, under: string) => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      const path = join(folder, entry.name);
      if (entry.isDirectory()) {
        walk(path, `${under}${entry.name}/`);
        continue;
      }
      if (!entry.isFile())
        throw new ExtensionValidationError(
          entry.isSymbolicLink() ? "extension_symlink_refused" : "extension_special_file_refused",
        );
      bytes += statSync(path).size;
      if (files.length >= MAX_EXTENSION_FILES) throw new ExtensionValidationError("too_many_extension_files");
      if (bytes > MAX_EXTENSION_UNPACKED_BYTES)
        throw new ExtensionValidationError("extension_unpacked_too_large");
      files.push({ path: `${under}${entry.name}`, data: readFileSync(path) });
    }
  };
  walk(dir, "");
  return zip(files.sort((a, b) => (a.path < b.path ? -1 : 1)));
}

/** The archive a caller gave, as bytes, a ZIP file or a folder. */
export function readExtension(source: string | Uint8Array): Uint8Array {
  if (typeof source !== "string") return source;
  const found = statSync(source);
  if (found.isDirectory()) return packExtensionDir(source);
  if (found.size > MAX_EXTENSION_ZIP_BYTES) throw new ExtensionValidationError("extension_too_large");
  return readFileSync(source);
}

export interface StagedExtension {
  readonly dir: string;
  readonly extension: CheckedExtension;
  cleanup(): void;
}

/** Unpacks an extension that passed every check into a private folder Chrome can load. */
export function stageExtension(source: string | Uint8Array): StagedExtension {
  const extension = checkExtension(readExtension(source));
  const dir = createSessionDir("extension");
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  try {
    for (const { path, data } of extension.files) {
      const target = join(dir, path);
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      writeFileSync(target, data, { mode: 0o600, flag: "wx" });
    }
  } catch (error) {
    cleanup();
    throw error;
  }
  return { dir, extension, cleanup };
}

export async function loadConfinedExtensions(
  cdp: QuietCdpClient,
  dirs: readonly string[],
  sendOptions?: CdpSendOptions,
): Promise<readonly { readonly path: string; readonly chromeExtensionId: string }[]> {
  const loaded: { readonly path: string; readonly chromeExtensionId: string }[] = [];
  for (const path of dirs) {
    const load = { path, enableInIncognito: true };
    const { id } = await cdp.send<{ id?: string }>("Extensions.loadUnpacked", load, sendOptions);
    if (!id) throw new Error(`Chrome did not load the extension in ${path}`);
    loaded.push({ path, chromeExtensionId: id });
  }
  return loaded;
}
