// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { DownloadReceipt } from "@belljar/contracts";

export interface PendingDownload {
  guid: string;
  url: string;
  suggestedFilename: string;
  startedAtMs: number;
  totalBytes: number;
  receivedBytes: number;
}

export function buildDownloadReceipt(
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
