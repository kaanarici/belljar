// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CapturedApiExchange, DownloadReceipt } from "@belljar/contracts";
import {
  CapturedTraffic,
  STREAMING_CONTENT_TYPE_PATTERN,
  shouldPromoteJsonResponse,
  type TrackedPendingRequest,
} from "./captured-traffic.ts";
import type { CdpSessionBridge } from "./cdp-bridge.ts";
import { redactRecordHeaders, sanitizeUrlAndQuery } from "./network-redaction.ts";

export { redactRecordHeaders, sanitizeJsonValue } from "./network-redaction.ts";

export interface ActionNetworkMark {
  readonly seq: number;
  readonly startedAtMs: number;
  readonly origin?: string;
}

/** A captured exchange tagged with the CDP resource type of the request that produced it. */
export type ObservedApiExchange = CapturedApiExchange & { resourceType: string };

export interface NetworkIdleFilter {
  readonly sinceSeq?: number;
  readonly sinceMs?: number;
  readonly origin?: string;
  readonly ignoreStreaming?: boolean;
}

interface RecentRequestCompletion {
  seq: number;
  startedAtMs: number;
  completedAtMs: number;
  origin: string;
  isStreaming: boolean;
  isSettleIgnored: boolean;
}

interface PendingDownload {
  guid: string;
  url: string;
  suggestedFilename: string;
  startedAtMs: number;
  totalBytes: number;
  receivedBytes: number;
}

export class NetworkCapture {
  private readonly traffic = new CapturedTraffic();
  private readonly bridge: CdpSessionBridge | null;
  private readonly pendingReads = new Set<Promise<void>>();
  private readonly unsubscribers: Array<() => void> = [];
  private readonly pendingDownloads = new Map<string, PendingDownload>();
  private readonly completedDownloads: DownloadReceipt[] = [];
  private readonly downloadWaiters: Array<{
    resolve: (receipt: DownloadReceipt) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];

  private downloadDir: string | null = null;
  private downloadsEnabled = false;
  private readonly recentCompletions: RecentRequestCompletion[] = [];
  private readonly updateListeners = new Set<() => void>();
  private closed = false;
  private readonly canToggleNetwork: boolean;
  private networkDomainEnabled: boolean;

  constructor(bridge: CdpSessionBridge | null, options: { allowNetworkToggle?: boolean } = {}) {
    this.bridge = bridge;
    this.canToggleNetwork = Boolean(bridge && options.allowNetworkToggle);
    this.networkDomainEnabled = Boolean(bridge);
    if (bridge) {
      this.attachListeners(bridge);
    }
  }

  get isNetworkDomainEnabled(): boolean {
    return this.networkDomainEnabled;
  }

  async ensureNetworkEnabled(): Promise<void> {
    if (!this.canToggleNetwork || !this.bridge || this.closed || this.networkDomainEnabled) return;
    try {
      await this.bridge.send("Network.enable", { maxPostDataSize: 0 });
      this.networkDomainEnabled = true;
    } catch {
      // Ignore if control is closing or read-only
    }
  }

  async disableNetworkIfIdle(): Promise<boolean> {
    if (!this.canToggleNetwork || !this.bridge || this.closed || !this.networkDomainEnabled) return false;
    if (
      this.traffic.inFlight.size > 0 ||
      this.pendingReads.size > 0 ||
      this.pendingDownloads.size > 0 ||
      this.downloadWaiters.length > 0
    ) {
      return false;
    }
    try {
      await this.bridge.send("Network.disable");
      this.networkDomainEnabled = false;
      return true;
    } catch {
      return false;
    }
  }

  /** Subscribe to every request start, response, finish, failure, captured body, and close. */
  onNetworkUpdate(listener: () => void): () => void {
    this.updateListeners.add(listener);
    return () => this.updateListeners.delete(listener);
  }

  private notifyUpdate(): void {
    for (const listener of [...this.updateListeners]) listener();
  }

  /** True once `remainingMs()` hits 0; false at `deadline` or close. Re-checks on events + one exact timer. */
  private waitForCondition(deadline: number, remainingMs: () => number): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const check = () => {
        clearTimeout(timer);
        const left = remainingMs();
        const untilDeadline = deadline - Date.now();
        if (left > 0 && untilDeadline > 0 && !this.closed) {
          timer = setTimeout(check, Math.min(left, untilDeadline));
          return;
        }
        off();
        resolve(left <= 0);
      };
      const off = this.onNetworkUpdate(check);
      check();
    });
  }

  get inFlightCount(): number {
    return this.traffic.inFlight.size;
  }

  markActionStart(origin?: string): ActionNetworkMark {
    return {
      seq: this.traffic.reqSeq,
      startedAtMs: Date.now(),
      ...(origin ? { origin } : {}),
    };
  }

  private matchesSettleFilter(
    entry: {
      seq: number;
      startedAtMs: number;
      origin: string;
      isStreaming: boolean;
      isSettleIgnored: boolean;
    },
    filter?: NetworkIdleFilter,
  ): boolean {
    if (!filter) return true;
    if (filter.sinceSeq !== undefined && entry.seq <= filter.sinceSeq) return false;
    if (filter.sinceMs !== undefined && entry.startedAtMs < filter.sinceMs) return false;
    if (filter.ignoreStreaming !== false && (entry.isStreaming || entry.isSettleIgnored)) return false;
    if (filter.origin && entry.origin && entry.origin !== filter.origin) return false;
    return true;
  }

  hasPendingSettleRequests(filter?: NetworkIdleFilter): boolean {
    if (!filter) return this.traffic.inFlight.size > 0;
    for (const req of this.traffic.inFlight.values()) {
      if (this.matchesSettleFilter(req, filter)) return true;
    }
    return false;
  }

  private getLastRelevantCompletionMs(filter: NetworkIdleFilter): number {
    let latest = 0;
    for (let i = this.recentCompletions.length - 1; i >= 0; i--) {
      const rec = this.recentCompletions[i];
      if (rec && this.matchesSettleFilter(rec, filter) && rec.completedAtMs > latest) {
        latest = rec.completedAtMs;
      }
    }
    return latest;
  }

  private recordCompletion(tracked: TrackedPendingRequest): void {
    this.recentCompletions.push({
      seq: tracked.seq,
      startedAtMs: tracked.startedAtMs,
      completedAtMs: Date.now(),
      origin: tracked.origin,
      isStreaming: tracked.isStreaming,
      isSettleIgnored: tracked.isSettleIgnored,
    });
    if (this.recentCompletions.length > 64) {
      this.recentCompletions.shift();
    }
  }

  get lastNetworkActivityMs(): number {
    return this.traffic.lastActivityMs;
  }

  get downloadDirectory(): string | null {
    return this.downloadDir;
  }

  getRedactedFields(): string[] {
    return [...this.traffic.redactedFields].sort();
  }

  getApiExchanges(sinceIndex = 0): CapturedApiExchange[] {
    return this.traffic.exchanges.slice(sinceIndex);
  }

  /** Exchanges whose request started after `sinceSeq` (an action mark), with their real resource type. */
  getObservedExchangesSince(sinceSeq: number): ObservedApiExchange[] {
    const out: ObservedApiExchange[] = [];
    for (const exchange of this.traffic.exchanges) {
      const meta = this.traffic.exchangeMeta.get(exchange);
      if (meta && meta.seq > sinceSeq) out.push({ ...exchange, resourceType: meta.resourceType });
    }
    return out;
  }

  getExchangeCount(): number {
    return this.traffic.exchanges.length;
  }

  getDownloads(): DownloadReceipt[] {
    return [...this.completedDownloads];
  }

  async enableDownloads(): Promise<string | null> {
    if (this.closed || !this.bridge) return null;
    if (this.downloadsEnabled && this.downloadDir) return this.downloadDir;

    const dir = mkdtempSync(join(tmpdir(), "belljar-dl-"));
    this.downloadDir = dir;
    try {
      await this.bridge.sendBrowser("Browser.setDownloadBehavior", {
        behavior: "allowAndName",
        downloadPath: dir,
        eventsEnabled: true,
      });
    } catch {
      await this.bridge
        .send("Page.setDownloadBehavior", {
          behavior: "allow",
          downloadPath: dir,
        })
        .catch(() => {});
    }
    this.downloadsEnabled = true;
    return dir;
  }

  async waitForDownload(timeoutMs = 10_000, sinceCount = 0): Promise<DownloadReceipt> {
    const existing = this.completedDownloads[sinceCount];
    if (existing) {
      return existing;
    }
    return new Promise<DownloadReceipt>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.downloadWaiters.findIndex((w) => w.resolve === resolve);
        if (idx !== -1) this.downloadWaiters.splice(idx, 1);
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for file download`));
      }, timeoutMs);
      this.downloadWaiters.push({ resolve, reject, timer });
    });
  }

  getInFlightApiRequests(sinceSeq?: number): Array<{ method: string; url: string }> {
    const out: Array<{ method: string; url: string }> = [];
    for (const req of this.traffic.inFlight.values()) {
      if (sinceSeq !== undefined && (req.seq <= sinceSeq || req.isStreaming || req.isSettleIgnored)) {
        continue;
      }
      if (req.isApiCandidate && req.status === undefined) {
        const { url } = sanitizeUrlAndQuery(req.rawUrl, this.traffic.redactedFields);
        out.push({ method: req.method, url });
      }
    }
    return out;
  }

  getUnfinishedRespondedApiCalls(): Array<{
    method: string;
    url: string;
    resourceType: string;
    status: number;
  }> {
    const out: Array<{ method: string; url: string; resourceType: string; status: number }> = [];
    for (const req of this.traffic.inFlight.values()) {
      if (req.isApiCandidate && req.status !== undefined) {
        const { url } = sanitizeUrlAndQuery(req.rawUrl, this.traffic.redactedFields);
        out.push({
          method: req.method,
          url,
          resourceType: req.resourceType === "xhr" ? "xhr" : "fetch",
          status: req.status,
        });
      }
    }
    return out;
  }

  async waitForInFlightApiRequests(timeoutMs = 2_000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    const drained = await this.waitForCondition(deadline, () =>
      [...this.traffic.inFlight.values()].some((req) => req.isApiCandidate) ? Number.POSITIVE_INFINITY : 0,
    );
    await this.flushPendingBodies(drained ? Math.min(400, Math.max(50, deadline - Date.now())) : 150);
    return drained;
  }

  async flushPendingBodies(timeoutMs = 500): Promise<void> {
    if (this.pendingReads.size === 0) return;
    await Promise.race([
      Promise.allSettled([...this.pendingReads]),
      new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
    ]);
  }

  async waitForNetworkIdle(idleMs = 60, timeoutMs = 5_000, filter?: NetworkIdleFilter): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    const idle = await this.waitForCondition(deadline, () => {
      if (this.hasPendingSettleRequests(filter)) return Number.POSITIVE_INFINITY;
      const lastMs = filter ? this.getLastRelevantCompletionMs(filter) : this.traffic.lastActivityMs;
      return lastMs === 0 ? 0 : idleMs - (Date.now() - lastMs);
    });
    if (idle) await this.flushPendingBodies(Math.min(300, Math.max(50, deadline - Date.now())));
    return idle;
  }

  private attachListeners(bridge: CdpSessionBridge): void {
    const offReq = this.traffic.observeRequests(bridge, () => this.notifyUpdate());

    const offRes = bridge.on("Network.responseReceived", (params) => {
      const requestId = typeof params.requestId === "string" ? params.requestId : "";
      const tracked = this.traffic.inFlight.get(requestId);
      const res = params.response as
        | { status?: number; headers?: Record<string, string>; mimeType?: string }
        | undefined;
      if (!tracked || !res) return;

      const { headers, redacted } = redactRecordHeaders(res.headers ?? {});
      for (const field of redacted) this.traffic.redactedFields.add(field);

      const contentType = headers["content-type"] ?? res.mimeType ?? "";
      tracked.status = res.status;
      tracked.responseHeaders = headers;
      tracked.contentType = contentType;
      if (STREAMING_CONTENT_TYPE_PATTERN.test(contentType)) {
        tracked.isStreaming = true;
        tracked.isSettleIgnored = true;
      }
      if (contentType.toLowerCase().includes("json") && shouldPromoteJsonResponse(tracked, res.status)) {
        tracked.isApiCandidate = true;
      }
      this.traffic.lastActivityMs = Date.now();
      this.notifyUpdate();
    });

    const offDone = bridge.on("Network.loadingFinished", (params) => {
      const requestId = typeof params.requestId === "string" ? params.requestId : "";
      const tracked = this.traffic.inFlight.get(requestId);
      if (!tracked) return;
      this.traffic.inFlight.delete(requestId);
      this.recordCompletion(tracked);
      this.traffic.lastActivityMs = Date.now();
      this.notifyUpdate();

      if (!tracked.isApiCandidate || this.closed) return;
      const encodedLen = typeof params.encodedDataLength === "number" ? params.encodedDataLength : 0;
      const task = this.traffic.captureExchangeBodies(bridge, tracked, encodedLen).catch(() => {});
      this.pendingReads.add(task);
      void task.finally(() => {
        this.pendingReads.delete(task);
        this.notifyUpdate();
      });
    });

    const offFail = bridge.on("Network.loadingFailed", (params) => {
      const requestId = typeof params.requestId === "string" ? params.requestId : "";
      const tracked = this.traffic.inFlight.get(requestId);
      if (tracked) {
        this.traffic.inFlight.delete(requestId);
        this.recordCompletion(tracked);
      }
      this.traffic.lastActivityMs = Date.now();
      this.notifyUpdate();
    });

    const handleDownloadBegin = (params: Record<string, unknown>) => {
      const guid = typeof params.guid === "string" ? params.guid : "";
      if (!guid) return;
      this.pendingDownloads.set(guid, {
        guid,
        url: typeof params.url === "string" ? params.url : "",
        suggestedFilename: typeof params.suggestedFilename === "string" ? params.suggestedFilename : guid,
        startedAtMs: Date.now(),
        totalBytes: 0,
        receivedBytes: 0,
      });
    };

    const handleDownloadProgress = (params: Record<string, unknown>) => {
      const guid = typeof params.guid === "string" ? params.guid : "";
      const state = typeof params.state === "string" ? params.state : "";
      const pending = this.pendingDownloads.get(guid);
      if (!pending) return;

      if (typeof params.totalBytes === "number") pending.totalBytes = params.totalBytes;
      if (typeof params.receivedBytes === "number") pending.receivedBytes = params.receivedBytes;

      if (state === "completed" || state === "canceled") {
        this.pendingDownloads.delete(guid);
        let filePath = this.downloadDir ? join(this.downloadDir, guid) : "";
        if (this.downloadDir && !existsSync(filePath)) {
          const fallback = join(this.downloadDir, pending.suggestedFilename);
          if (existsSync(fallback)) filePath = fallback;
        }
        let sha256 = "";
        let actualBytes = pending.receivedBytes;
        if (state === "completed" && filePath && existsSync(filePath)) {
          const content = readFileSync(filePath);
          actualBytes = content.byteLength;
          sha256 = createHash("sha256").update(content).digest("hex");
        }
        const receipt: DownloadReceipt = {
          guid,
          url: pending.url,
          suggestedFilename: pending.suggestedFilename,
          filePath,
          totalBytes: pending.totalBytes || actualBytes,
          receivedBytes: actualBytes,
          sha256,
          state: state === "completed" ? "completed" : "canceled",
          durationMs: Math.max(1, Date.now() - pending.startedAtMs),
        };
        this.completedDownloads.push(receipt);
        for (;;) {
          const waiter = this.downloadWaiters.shift();
          if (!waiter) break;
          clearTimeout(waiter.timer);
          waiter.resolve(receipt);
        }
      }
    };

    const offDlBeginBrowser = bridge.onAny("Browser.downloadWillBegin", handleDownloadBegin);
    const offDlProgBrowser = bridge.onAny("Browser.downloadProgress", handleDownloadProgress);
    const offDlBeginPage = bridge.on("Page.downloadWillBegin", handleDownloadBegin);
    const offDlProgPage = bridge.on("Page.downloadProgress", handleDownloadProgress);

    this.unsubscribers.push(
      offReq,
      offRes,
      offDone,
      offFail,
      offDlBeginBrowser,
      offDlProgBrowser,
      offDlBeginPage,
      offDlProgPage,
    );
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const off of this.unsubscribers) off();
    this.unsubscribers.length = 0;
    for (const waiter of this.downloadWaiters) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error("NetworkCapture closed while waiting for download"));
    }
    this.downloadWaiters.length = 0;
    this.notifyUpdate();
    if (this.downloadDir) {
      try {
        rmSync(this.downloadDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  }
}
