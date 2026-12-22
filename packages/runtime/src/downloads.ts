// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { type DownloadReceipt, settlesWithin } from "@belljar/contracts";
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
  /** Where the files go. Null until somebody asks for downloads. */
  dir: string | null = null;
  readonly #started = new Map<string, Started>();
  readonly #done: DownloadReceipt[] = [];
  #ready?: Promise<string>;
  #next = Promise.withResolvers<DownloadReceipt | undefined>();
  #isClosed = false;

  /** Downloads that ever began. */
  get count(): number {
    return this.#started.size + this.#done.length;
  }
  /** Chrome is writing a file. */
  get isBusy(): boolean {
    return this.#started.size > 0;
  }

  receipts(): DownloadReceipt[] {
    return [...this.#done];
  }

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
    if (!this.#done.some(({ guid }) => guid === started.guid))
      this.#started.set(started.guid, { startedAtMs: Date.now(), ...started });
  };

  readonly onProgress = ({ guid, state, totalBytes = 0, receivedBytes = 0 }: Progress): void => {
    const started = this.#started.get(guid);
    if (!started || (state !== "completed" && state !== "canceled")) return;
    this.#started.delete(guid);
    const { url = "", suggestedFilename = guid, startedAtMs } = started;
    // A driver may have asked Chrome to use the names of the files.
    const paths = this.dir ? [join(this.dir, guid), join(this.dir, suggestedFilename)] : [""];
    const filePath = paths.find(existsSync) ?? paths[0] ?? "";
    const file = state === "completed" && existsSync(filePath) ? readFileSync(filePath) : undefined;
    const bytes = file?.byteLength ?? receivedBytes;
    const receipt: DownloadReceipt = {
      guid,
      url,
      suggestedFilename,
      filePath,
      state,
      totalBytes: totalBytes || bytes,
      receivedBytes: bytes,
      sha256: file ? createHash("sha256").update(file).digest("hex") : "",
      durationMs: Math.max(1, Date.now() - startedAtMs),
    };
    this.#done.push(receipt);
    this.#next.resolve(receipt);
    this.#next = Promise.withResolvers();
  };

  /** The first download, or the next one if there was none yet. */
  async wait(timeoutMs: number): Promise<DownloadReceipt> {
    const { promise } = this.#next;
    const isIn = this.#done[0] || this.#isClosed || (await settlesWithin(promise, timeoutMs));
    if (!isIn) throw new Error(`Timed out after ${timeoutMs}ms waiting for file download`);
    const receipt = this.#done[0] ?? (this.#isClosed ? undefined : await promise);
    if (!receipt) throw new Error("the session closed while waiting for a download");
    return receipt;
  }

  close(): void {
    this.#isClosed = true;
    this.#next.resolve(undefined);
    if (this.dir) rmSync(this.dir, { recursive: true, force: true });
  }
}
