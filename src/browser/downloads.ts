// SPDX-License-Identifier: Apache-2.0
// What the browser downloads, in downloads/ under the name its site gives it, or the next free one: "report (1).csv".
// The name is chosen when a download begins, and programs hear that name, so that nobody reads an older file for this
// one. Chrome writes the file under a name of its own; the room moves it when it is whole, and only then says so.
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
  /** Where only the room writes. */
  readonly folder: string;
  /** Copies a file as a program in the room would read it. */
  readonly stage: (path: string) => Promise<string>;
  /** `path` is from the folder of the room. With the reason, if it is not there after all. */
  readonly onFiled: (path: string, url: string, lost?: string) => void;
}

/** A site's name for a file as one that is safe in a folder and in an address. */
const safeName = (name: string) =>
  // biome-ignore lint/suspicious/noControlCharactersInRegex: no name of a file has them
  name.replace(/[/\\#?%\x00-\x1f]/g, "_").replace(/^\.+/, "_") || "download";

export class Downloads {
  readonly #all = new Map<string, TrackedDownload>();
  /** Names of those that are not there yet, in small letters: for some disks that is one name. */
  readonly #reserved = new Set<string>();

  constructor(private readonly options: DownloadsOptions) {
    options.devtools.listen((method, params) => {
      const { guid = "", state, filePath } = params as Record<string, string>;
      if (method === "Browser.downloadWillBegin") this.nameOf(params as unknown as DownloadStart);
      if (method === "Browser.downloadProgress" && state !== "inProgress")
        void this.#onEnd(guid, state === "completed" ? (filePath ?? join(options.folder, guid)) : undefined);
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

  /** What a download is called in the folder, whoever hears of it first: the room or a program. */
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

  /** `path` is where Chrome wrote it; undefined if it was cancelled. */
  async #onEnd(guid: string, path?: string): Promise<void> {
    const download = this.#of(guid);
    const name = this.nameOf({ guid });
    try {
      if (path) await this.#file(name, download.url, path);
    } catch (error) {
      // Whoever had it written elsewhere may have moved it on already.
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
      // From another disk.
      copyFileSync(source, join(folder, name));
      unlinkSync(source);
    }
    onFiled(this.#pathOf(name), url);
  }

  /** Until it has its name, or for a moment, should the room not hear of it. */
  whenFiled(guid: string): Promise<unknown> {
    return Promise.race([this.#of(guid).filed.promise, Bun.sleep(WAIT_MS)]);
  }
}
