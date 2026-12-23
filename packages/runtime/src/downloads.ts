// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  CatalogOpError,
  type DownloadReceipt,
  FreeNames,
  isSafeBasename,
  settlesWithin,
} from "@belljar/contracts";
import type { QuietBrowserControl } from "@belljar/engine";
import { createSessionDir } from "@belljar/engine/internal";

interface Started {
  readonly guid: string;
  readonly url?: string;
  readonly suggestedFilename?: string;
  readonly startedAtMs: number;
}
interface Progress {
  readonly guid: string;
  readonly state?: string;
  readonly totalBytes?: number;
  readonly receivedBytes?: number;
}

/** What Chrome saves for the session: what it is still writing, what is done, and who waits for a file. */
export class Downloads {
  /** Where the files go. Null until Chrome was told. */
  dir: string | null = null;
  readonly #started = new Map<string, Started>();
  readonly #done: DownloadReceipt[] = [];
  readonly #names = new FreeNames();
  readonly #doneGuids = new Set<string>();
  /** How many of them somebody waited for. */
  #taken = 0;
  #ready?: Promise<string>;
  #next = Promise.withResolvers<void>();
  #isClosed = false;

  /** Downloads that ever began. */
  get count(): number {
    return this.#started.size + this.#done.length;
  }
  /** Chrome is writing a file. */
  get isBusy(): boolean {
    return this.#started.size > 0;
  }

  readonly receipts = (): DownloadReceipt[] => [...this.#done];

  follow(control: QuietBrowserControl): void {
    for (const domain of ["Browser", "Page"]) {
      const on = (event: string, handler: (params: never) => void) =>
        control.onClose(
          control.cdp.on(`${domain}.${event}`, (params, sessionId) => {
            if (!sessionId || sessionId === control.sessionId) handler(params as never);
          }),
        );
      on("downloadWillBegin", this.onBegin);
      on("downloadProgress", this.onProgress);
    }
  }

  /** Has Chrome save files from now on, and says where. */
  enable(control: QuietBrowserControl): Promise<string> {
    this.#ready ??= (async () => {
      this.dir ??= createSessionDir("downloads");
      const settings = { behavior: "allowAndName", downloadPath: this.dir, eventsEnabled: true };
      await control.send("Browser.setDownloadBehavior", settings, { isForBrowser: true });
      return this.dir;
    })().catch((error) => {
      this.#ready = undefined;
      throw error;
    });
    return this.#ready;
  }

  readonly onBegin = (started: Omit<Started, "startedAtMs">): void => {
    if (!this.#doneGuids.has(started.guid))
      this.#started.set(started.guid, { startedAtMs: Date.now(), ...started });
  };

  readonly onProgress = ({ guid, state, totalBytes = 0, receivedBytes = 0 }: Progress): void => {
    const started = this.#started.get(guid);
    if (!started || (state !== "completed" && state !== "canceled")) return;
    this.#started.delete(guid);
    const { url = "", suggestedFilename = "", startedAtMs } = started;
    // Half a character cannot be sent, nor be asked for.
    const called = suggestedFilename.toWellFormed();
    const wanted = isSafeBasename(called) ? called : guid;
    const filename = state === "completed" ? this.#names.take(wanted) : wanted;
    // A driver may have asked Chrome to use the names of the files.
    const paths = this.dir ? [join(this.dir, guid), join(this.dir, wanted)] : [""];
    const filePath = paths.find(existsSync) ?? paths[0] ?? "";
    const file = state === "completed" && existsSync(filePath) ? readFileSync(filePath) : undefined;
    const bytes = file?.byteLength ?? receivedBytes;
    const receipt: DownloadReceipt = {
      guid,
      url,
      filename,
      filePath,
      state,
      totalBytes: totalBytes || bytes,
      receivedBytes: bytes,
      sha256: file ? createHash("sha256").update(file).digest("hex") : "",
      durationMs: Math.max(1, Date.now() - startedAtMs),
    };
    this.#done.push(receipt);
    this.#doneGuids.add(guid);
    this.#next.resolve();
    this.#next = Promise.withResolvers();
  };

  /** The next finished download that nobody waited for yet. */
  async next(timeoutMs: number): Promise<DownloadReceipt> {
    for (const deadline = Date.now() + timeoutMs; ; ) {
      const receipt = this.#done[this.#taken];
      if (receipt) {
        this.#taken += 1;
        if (receipt.state === "completed") return receipt;
        const why = `The download of ${receipt.filename} was canceled`;
        throw new CatalogOpError("not_found", "download_canceled", why);
      }
      if (this.#isClosed) throw new Error("the session closed while waiting for a download");
      if (await settlesWithin(this.#next.promise, deadline - Date.now())) continue;
      const why = this.isBusy ? "A download is still under way" : "The page started no new download";
      throw new CatalogOpError("not_found", "no_download", `${why} after ${timeoutMs} ms`);
    }
  }

  close(): void {
    this.#isClosed = true;
    this.#next.resolve();
    if (this.dir) rmSync(this.dir, { recursive: true, force: true });
  }
}
