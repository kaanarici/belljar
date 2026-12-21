// SPDX-License-Identifier: Apache-2.0
// Extension fields for `open()`: remote ids pass through, local sources and stored ids are staged per session.
import { ExtensionValidationError, MAX_EXTENSIONS_PER_LEASE } from "@belljar/contracts/extensions";
import type { OpenSessionOptions } from "./browser-options.ts";
import {
  checkExtensionId,
  type ExtensionsClient,
  LocalExtensionsClient,
  resolveLocalExtensionDirs,
} from "./extensions.ts";

/** Staged dirs shared by a session and its forks; removed when the last holder releases. */
export class StagedExtensionSet {
  #refs = 0;
  constructor(private readonly cleanup: () => void) {}
  retain(): () => void {
    this.#refs += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#refs -= 1;
      if (this.#refs === 0) this.cleanup();
    };
  }
  /** Holds the dirs while `launch` runs, so a failed launch removes them and a launched session keeps them. */
  async during<T>(launch: () => Promise<T>): Promise<T> {
    const release = this.retain();
    try {
      return await launch();
    } finally {
      release();
    }
  }
}

/** Tracks active session extension releasers so browser shutdown cleans up even if a session close failed. */
export class ExtensionLeaseRegistry {
  readonly #releasers = new Set<() => void>();
  retain(set: StagedExtensionSet | undefined): (() => void) | undefined {
    if (!set) return undefined;
    const raw = set.retain();
    const release = () => {
      this.#releasers.delete(release);
      raw();
    };
    this.#releasers.add(release);
    return release;
  }
  releaseAll(): void {
    for (const release of [...this.#releasers]) release();
  }
}

/** `open()` lease fields: remote clients pass ids through; local ones stage sources and stored ids now. */
export async function prepareOpenExtensions(
  options: Pick<OpenSessionOptions, "extensions" | "extensionIds">,
  client: ExtensionsClient,
): Promise<{ extensionIds?: string[]; stagedExtensionDirs?: string[]; staged?: StagedExtensionSet }> {
  const ids = options.extensionIds?.map(checkExtensionId) ?? [];
  if (!(client instanceof LocalExtensionsClient)) {
    if (options.extensions?.length) {
      throw new ExtensionValidationError(
        "local_extensions_unsupported_remote: upload with browser.extensions.upload(id, source), then open({ extensionIds })",
      );
    }
    if (ids.length > MAX_EXTENSIONS_PER_LEASE) throw new ExtensionValidationError("too_many_extensions");
    return ids.length > 0 ? { extensionIds: ids } : {};
  }
  if (!options.extensions?.length && ids.length === 0) return {};
  const { dirs, cleanup } = await resolveLocalExtensionDirs({
    ...(options.extensions ? { extensions: options.extensions } : {}),
    extensionIds: ids,
    ...(client.store ? { artifactStore: client.store } : {}),
    principalId: client.principalId,
  });
  return { stagedExtensionDirs: dirs, staged: new StagedExtensionSet(cleanup) };
}
