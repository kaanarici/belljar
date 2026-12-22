// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { DownloadReceipt } from "@belljar/contracts";

interface PendingDownload {
  guid: string;
  url: string;
  suggestedFilename: string;
  startedAtMs: number;
  totalBytes: number;
  receivedBytes: number;
}

function buildDownloadReceipt(
  pending: PendingDownload,
  downloadDir: string | null,
  state: "completed" | "canceled",
): DownloadReceipt {
  let filePath = downloadDir ? join(downloadDir, pending.guid) : "";
  if (downloadDir && !existsSync(filePath)) {
    const fallback = join(downloadDir, pending.suggestedFilename);
    if (existsSync(fallback)) filePath = fallback;
  }
  let sha256 = "";
  let actualBytes = pending.receivedBytes;
  if (state === "completed" && filePath && existsSync(filePath)) {
    const content = readFileSync(filePath);
    actualBytes = content.byteLength;
    sha256 = createHash("sha256").update(content).digest("hex");
  }
  return {
    guid: pending.guid,
    url: pending.url,
    suggestedFilename: pending.suggestedFilename,
    filePath,
    totalBytes: pending.totalBytes || actualBytes,
    receivedBytes: actualBytes,
    sha256,
    state,
    durationMs: Math.max(1, Date.now() - pending.startedAtMs),
  };
}

interface DownloadWaiter {
  resolve: (receipt: DownloadReceipt) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** Follows Chrome's download events: what is still being written, what finished, and who waits for it. */
export class DownloadTracker {
  /** Where Chrome saves; set when downloads are enabled. */
  dir: string | null = null;
  readonly #pending = new Map<string, PendingDownload>();
  readonly #receipts: DownloadReceipt[] = [];
  readonly #waiters: DownloadWaiter[] = [];

  get isBusy(): boolean {
    return this.#pending.size > 0 || this.#waiters.length > 0;
  }

  receipts(): DownloadReceipt[] {
    return [...this.#receipts];
  }

  /**
   * Guids Chrome has not announced as finished. It reserves an empty file under the final name first, so
   * such a file may be on disk without its bytes.
   */
  unfinished(): ReadonlySet<string> {
    return new Set(this.#pending.keys());
  }

  readonly onBegin = (params: Record<string, unknown>): void => {
    const guid = typeof params.guid === "string" ? params.guid : "";
    if (!guid) return;
    this.#pending.set(guid, {
      guid,
      url: typeof params.url === "string" ? params.url : "",
      suggestedFilename: typeof params.suggestedFilename === "string" ? params.suggestedFilename : guid,
      startedAtMs: Date.now(),
      totalBytes: 0,
      receivedBytes: 0,
    });
  };

  readonly onProgress = (params: Record<string, unknown>): void => {
    const guid = typeof params.guid === "string" ? params.guid : "";
    const state = typeof params.state === "string" ? params.state : "";
    const pending = this.#pending.get(guid);
    if (!pending) return;

    if (typeof params.totalBytes === "number") pending.totalBytes = params.totalBytes;
    if (typeof params.receivedBytes === "number") pending.receivedBytes = params.receivedBytes;
    if (state !== "completed" && state !== "canceled") return;

    this.#pending.delete(guid);
    const receipt = buildDownloadReceipt(pending, this.dir, state);
    this.#receipts.push(receipt);
    for (const waiter of this.#waiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.resolve(receipt);
    }
  };

  async wait(timeoutMs: number): Promise<DownloadReceipt> {
    const existing = this.#receipts[0];
    if (existing) return existing;
    return new Promise<DownloadReceipt>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.#waiters.findIndex((w) => w.resolve === resolve);
        if (idx !== -1) this.#waiters.splice(idx, 1);
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for file download`));
      }, timeoutMs);
      this.#waiters.push({ resolve, reject, timer });
    });
  }

  close(): void {
    for (const waiter of this.#waiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error("NetworkCapture closed while waiting for download"));
    }
  }
}
