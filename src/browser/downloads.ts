// SPDX-License-Identifier: Apache-2.0
// Downloads are stored in downloads/ under the name that the site gives them, or the next free one: "report (1).csv".
// The name is chosen when a download begins, and programs are told that name, so that nobody reads an older file by
// mistake. Chrome writes the file under a generated name. The room renames it once it is complete, and only then
// reports it.
import { copyFileSync, existsSync, renameSync, unlinkSync } from "node:fs";
import { basename, dirname, extname, join } from "node:path";
import type { DevTools } from "./devtools.ts";

const WAIT_MS = 3_000;
const MAX_STEM = 180;
const MAX_ENDING = 20;

export interface DownloadStart {
  readonly guid: string;
  readonly url?: string;
  readonly suggestedFilename?: string;
}
interface TrackedDownload {
  name?: string;
  url: string;
  readonly filed: PromiseWithResolvers<void>;
}
interface DownloadsOptions {
  readonly devtools: DevTools;
  /** The folder for downloads, which only the room may write. */
  readonly folder: string;
  /** Copies a file with the permissions of a program in the room. */
  readonly stage: (path: string) => Promise<string>;
  /** `path` is relative to the folder of the room. `lost` is the reason if the file could not be stored there. */
  readonly onFiled: (path: string, url: string, lost?: string) => void;
}

/** Makes a site's name for a file safe to use in a folder and in a URL. */
const safeName = (name: string) =>
  // biome-ignore lint/suspicious/noControlCharactersInRegex: file names must not contain them
  name.replace(/[/\\#?%\x00-\x1f]/g, "_").replace(/^\.+/, "_") || "download";

export class Downloads {
  readonly #all = new Map<string, TrackedDownload>();
  /** The names of downloads in progress, in lowercase, because some file systems ignore case. */
  readonly #reserved = new Set<string>();

  constructor(private readonly options: DownloadsOptions) {
    options.devtools.listen({
      "Browser.downloadWillBegin": (params) => void this.nameOf(params as unknown as DownloadStart),
      "Browser.downloadProgress": (params) => {
        const { guid = "", state, filePath } = params as Record<string, string>;
        if (state === "inProgress") return;
        void this.#onEnd(guid, state === "completed" ? (filePath ?? join(options.folder, guid)) : undefined);
      },
    });
  }
  #pathOf(name: string): string {
    return join(basename(this.options.folder), name);
  }
  #of(guid: string): TrackedDownload {
    const known = this.#all.get(guid) ?? { url: "", filed: Promise.withResolvers<void>() };
    this.#all.set(guid, known);
    return known;
  }

  /** Returns the name of a download in the folder. The first caller, the room or a program, causes it to be chosen. */
  nameOf({ guid, url, suggestedFilename = "" }: DownloadStart): string {
    const download = this.#of(guid);
    download.url ||= url ?? "";
    if (download.name) return download.name;
    download.name = this.#freeName(safeName(suggestedFilename));
    this.#reserved.add(download.name.toLowerCase());
    return download.name;
  }
  #freeName(name: string): string {
    const ending = extname(name);
    const stem = name.slice(0, name.length - ending.length).slice(0, MAX_STEM);
    for (let i = 0; ; i += 1) {
      const free = `${stem}${i ? ` (${i})` : ""}${ending.slice(0, MAX_ENDING)}`;
      const isTaken = this.#reserved.has(free.toLowerCase()) || existsSync(join(this.options.folder, free));
      if (!isTaken) return free;
    }
  }

  /** `path` is where Chrome wrote the file; undefined if the download was cancelled. */
  async #onEnd(guid: string, path?: string): Promise<void> {
    const download = this.#of(guid);
    const name = this.nameOf({ guid });
    try {
      if (path) await this.#file(name, download.url, path);
    } catch (error) {
      // A program that had the file written elsewhere may have moved it already.
      const isOurs = path !== undefined && dirname(path) === this.options.folder;
      if (isOurs) this.options.onFiled(this.#pathOf(name), download.url, (error as Error).message);
    }
    this.#reserved.delete(name.toLowerCase());
    download.filed.resolve();
  }
  async #file(name: string, url: string, from: string): Promise<void> {
    const { folder, stage, onFiled } = this.options;
    const source = dirname(from) === folder ? from : await stage(from);
    try {
      renameSync(source, join(folder, name));
    } catch {
      // The file cannot be renamed across file systems, so copy it.
      copyFileSync(source, join(folder, name));
      unlinkSync(source);
    }
    onFiled(this.#pathOf(name), url);
  }

  /** Waits until the file has its final name, but only for a moment, in case the room is not told of the download. */
  whenFiled(guid: string): Promise<unknown> {
    return Promise.race([this.#of(guid).filed.promise, Bun.sleep(WAIT_MS)]);
  }
}
