// SPDX-License-Identifier: Apache-2.0
// What the browser downloads, in downloads/ under the name its site gives it, or the next free one: "report (1).csv".
// The name is chosen when the download begins, and is the one that programs hear, so that nobody reads an older file for
// this one. Chrome writes it under a name of its own, and for a program that said so elsewhere in the folder. When it is
// whole the room files it, and only then do programs hear that it is.
import { copyFileSync, existsSync, renameSync, unlinkSync } from "node:fs";
import { dirname, extname, join } from "node:path";
import type { Params } from "./line.ts";

const WAIT_MS = 3_000;

interface Download {
  name?: string;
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
  /** Names of those that are not there yet, in small letters: for some disks that is one name. */
  readonly #taken = new Set<string>();

  constructor(private readonly options: DownloadsOptions) {}

  #of(guid: string): Download {
    const known = this.#all.get(guid);
    if (known) return known;
    const download: Download = { url: "", filed: Promise.withResolvers<void>() };
    this.#all.set(guid, download);
    return download;
  }

  onEvent(method: string, params: Params): void {
    const { guid = "", url = "", suggestedFilename, state, filePath } = params as Record<string, string>;
    const download = this.#of(guid);
    if (method === "Browser.downloadWillBegin") {
      download.url = url;
      this.nameOf(guid, suggestedFilename);
      return;
    }
    if (state !== "completed" && state !== "canceled") return;
    const name = this.nameOf(guid);
    const end = () => {
      this.#taken.delete(name.toLowerCase());
      download.filed.resolve();
    };
    if (state === "canceled") return void end();
    // Whoever has it may have moved it on already.
    this.#file(name, download.url, filePath ?? join(this.options.folder, guid))
      .catch(() => {})
      .finally(end);
  }

  /** What it is called in the folder, whoever hears of it first: the room or a program. */
  nameOf(guid: string, suggested = ""): string {
    const download = this.#of(guid);
    if (download.name) return download.name;
    download.name = this.#freeName(suggested);
    this.#taken.add(download.name.toLowerCase());
    return download.name;
  }

  async #file(name: string, url: string, from: string): Promise<void> {
    const { folder, stage, onFiled } = this.options;
    const copy = dirname(from) === folder ? from : await stage(from);
    try {
      renameSync(copy, join(folder, name));
    } catch {
      // From another disk.
      copyFileSync(copy, join(folder, name));
      unlinkSync(copy);
    }
    onFiled(name, url);
  }
  #freeName(given: string): string {
    // biome-ignore lint/suspicious/noControlCharactersInRegex: no name of a file has them
    const name = given.replace(/[/\\\x00-\x1f]/g, "_").replace(/^\.+/, "_") || "download";
    const end = extname(name).slice(0, 20);
    const stem = name.slice(0, name.length - extname(name).length).slice(0, 180);
    for (let i = 0; ; i += 1) {
      const free = i ? `${stem} (${i})${end}` : `${stem}${end}`;
      if (!this.#taken.has(free.toLowerCase()) && !existsSync(join(this.options.folder, free))) return free;
    }
  }

  /** Until it is filed, or for a moment, should the room not hear of it. */
  filed(guid: string): Promise<unknown> {
    return Promise.race([this.#of(guid).filed.promise, Bun.sleep(WAIT_MS)]);
  }
}
