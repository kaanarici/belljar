// SPDX-License-Identifier: Apache-2.0
// What the browser downloads, in downloads/ under the name its site gives it. Chrome writes it under a name of its own,
// and for a program that said so elsewhere in the folder. When it is whole the room files it, and only then do programs
// hear that it is.
import { copyFileSync, existsSync, renameSync, unlinkSync } from "node:fs";
import { dirname, extname, join } from "node:path";
import type { Params } from "./line.ts";

const WAIT_MS = 3_000;

interface Download {
  name: string;
  url: string;
  readonly filed: PromiseWithResolvers<void>;
}

interface DownloadsOptions {
  /** Where only the room writes. */
  readonly folder: string;
  /** Copies a file as a program in the room would, to where such programs cannot change it. */
  readonly stage: (path: string) => Promise<string>;
  readonly onFiled: (name: string, url: string) => void;
}

export class Downloads {
  readonly #all = new Map<string, Download>();

  constructor(private readonly options: DownloadsOptions) {}

  #of(guid: string): Download {
    const known = this.#all.get(guid);
    if (known) return known;
    const download = { name: "", url: "", filed: Promise.withResolvers<void>() };
    this.#all.set(guid, download);
    return download;
  }

  onEvent(method: string, params: Params): void {
    const { guid, url, suggestedFilename, state, filePath } = params as Record<string, string>;
    const download = this.#of(String(guid));
    if (method === "Browser.downloadWillBegin")
      Object.assign(download, { name: suggestedFilename ?? "", url: url ?? "" });
    else if (state === "canceled") download.filed.resolve();
    else if (state === "completed")
      // Whoever has it may have moved it on already.
      this.#file(download, filePath ?? join(this.options.folder, String(guid)))
        .catch(() => {})
        .finally(download.filed.resolve);
  }

  async #file(download: Download, from: string): Promise<void> {
    const { folder, stage, onFiled } = this.options;
    const copy = dirname(from) === folder ? from : await stage(from);
    const name = this.#freeName(download.name);
    try {
      renameSync(copy, join(folder, name));
    } catch {
      // From another disk.
      copyFileSync(copy, join(folder, name));
      unlinkSync(copy);
    }
    onFiled(name, download.url);
  }
  #freeName(given: string): string {
    // biome-ignore lint/suspicious/noControlCharactersInRegex: no name of a file has them
    const name = given.replace(/[/\\\x00-\x1f]/g, "_").replace(/^\.+/, "_") || "download";
    const end = extname(name).slice(0, 20);
    const stem = name.slice(0, name.length - extname(name).length).slice(0, 180);
    for (let i = 0; ; i += 1) {
      const free = i ? `${stem} (${i})${end}` : `${stem}${end}`;
      if (!existsSync(join(this.options.folder, free))) return free;
    }
  }

  /** Until it is filed, or for a moment, should the room not hear of it. */
  filed(guid: string): Promise<unknown> {
    return Promise.race([this.#of(guid).filed.promise, Bun.sleep(WAIT_MS)]);
  }
}
