// SPDX-License-Identifier: Apache-2.0
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CapturedApiExchange, DownloadReceipt } from "@belljar/contracts";
import {
  CapturedTraffic,
  type CapturedTrafficOptions,
  type ExchangeSlice,
  type ObservedApiExchange,
  type ObservedRequestOutcome,
  STREAMING_CONTENT_TYPE_PATTERN,
  shouldPromoteJsonResponse,
} from "./captured-traffic.ts";
import type { CdpSessionBridge } from "./cdp-bridge.ts";
import { buildDownloadReceipt, type PendingDownload } from "./network-downloads.ts";
import { redactRecordHeaders, sanitizeUrlAndQuery } from "./network-redaction.ts";

export type {
  CapturedTrafficOptions,
  ObservedApiExchange,
  ObservedRequestOutcome,
} from "./captured-traffic.ts";
export { redactRecordHeaders, sanitizeJsonValue } from "./network-redaction.ts";

export interface ActionNetworkMark {
  readonly seq: number;
  readonly startedAtMs: number;
  readonly origin?: string;
}

export interface NetworkIdleFilter {
  readonly sinceSeq?: number;
  readonly sinceMs?: number;
  readonly origin?: string;
  readonly ignoreStreaming?: boolean;
}

export class NetworkCapture {
  private readonly traffic: CapturedTraffic;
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
  private readonly updateListeners = new Set<() => void>();
  private closed = false;
  private readonly canToggleNetwork: boolean;
  private readonly isExternalWriterActive?: () => boolean;
  private readonly networkDisabledSessions = new Set<string>();
  private readonly mainFrameIds = new Map<string, string>();
  private readonly ambientNavSessions = new Set<string>();
  private inActionSameDocNavCount = 0;

  constructor(
    bridge: CdpSessionBridge | null,
    options: CapturedTrafficOptions & { allowNetworkToggle?: boolean } = {},
  ) {
    this.traffic = new CapturedTraffic(options);
    this.bridge = bridge;
    this.canToggleNetwork = Boolean(bridge && options.allowNetworkToggle);
    this.isExternalWriterActive = options.isExternalWriterActive;
    if (bridge) {
      this.attachListeners(bridge);
    }
  }

  get isNetworkDomainEnabled(): boolean {
    return Boolean(this.bridge) && !this.networkDisabledSessions.has(this.bridge?.sessionId ?? "");
  }

  get mainFrameId(): string | undefined {
    return this.mainFrameIds.get(this.bridge?.sessionId ?? "");
  }

  get hasAmbientSameDocNav(): boolean {
    return this.ambientNavSessions.has(this.bridge?.sessionId ?? "");
  }

  beginActionWindow(): void {
    if (!this.traffic.isActionActive) this.inActionSameDocNavCount = 0;
    this.traffic.beginActionWindow();
  }

  endActionWindow(): void {
    this.traffic.endActionWindow();
    if (!this.traffic.isActionActive) this.inActionSameDocNavCount = 0;
  }

  async ensureNetworkEnabled(): Promise<void> {
    if (!this.canToggleNetwork || !this.bridge || this.closed || this.isNetworkDomainEnabled) return;
    const sid = this.bridge.sessionId ?? "";
    try {
      await this.bridge.send("Network.enable", { maxPostDataSize: 0 });
      this.networkDisabledSessions.delete(sid);
    } catch {
      // Ignore if control is closing or read-only
    }
  }

  async disableNetworkIfIdle(): Promise<boolean> {
    if (!this.canToggleNetwork || !this.bridge || this.closed || !this.isNetworkDomainEnabled) return false;
    const hasBlockingInFlight = [...this.traffic.inFlight.values()].some((r) => !r.isSettleIgnored);
    if (
      hasBlockingInFlight ||
      this.pendingReads.size > 0 ||
      this.pendingDownloads.size > 0 ||
      this.downloadWaiters.length > 0
    ) {
      return false;
    }
    const sid = this.bridge.sessionId ?? "";
    try {
      await this.bridge.send("Network.disable");
      this.networkDisabledSessions.add(sid);
      for (const [id, req] of this.traffic.inFlight) {
        if (req.isSettleIgnored) this.traffic.inFlight.delete(id);
      }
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
    for (let i = this.traffic.outcomes.length - 1; i >= 0; i--) {
      const rec = this.traffic.outcomes[i];
      if (
        rec &&
        rec.completedAtMs !== undefined &&
        this.matchesSettleFilter(rec, filter) &&
        rec.completedAtMs > latest
      ) {
        latest = rec.completedAtMs;
      }
    }
    return latest;
  }

  /** In-flight, completed, and failed requests started after `sinceSeq` (synchronous, no body wait). */
  getRequestOutcomesSince(sinceSeq: number): ObservedRequestOutcome[] {
    return this.traffic.outcomesSince(sinceSeq);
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
    return this.traffic.sliceExchanges(sinceIndex);
  }
  getApiExchangesSince(sinceIndex = 0): ExchangeSlice {
    return this.traffic.sliceExchangesWithGap(sinceIndex);
  }
  /** Exchanges whose request started after `sinceSeq` (an action mark), with their real resource type. */
  getObservedExchangesSince(sinceSeq: number): ObservedApiExchange[] {
    return this.traffic.observedSince(sinceSeq);
  }
  getExchangeCount(): number {
    return this.traffic.totalCapturedCount;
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
        .send("Page.setDownloadBehavior", { behavior: "allow", downloadPath: dir })
        .catch(() => {});
    }
    this.downloadsEnabled = true;
    return dir;
  }

  async waitForDownload(timeoutMs = 10_000, sinceCount = 0): Promise<DownloadReceipt> {
    const existing = this.completedDownloads[sinceCount];
    if (existing) return existing;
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

  private handleDownloadBegin(params: Record<string, unknown>): void {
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
  }

  private handleDownloadProgress(params: Record<string, unknown>): void {
    const guid = typeof params.guid === "string" ? params.guid : "";
    const state = typeof params.state === "string" ? params.state : "";
    const pending = this.pendingDownloads.get(guid);
    if (!pending) return;

    if (typeof params.totalBytes === "number") pending.totalBytes = params.totalBytes;
    if (typeof params.receivedBytes === "number") pending.receivedBytes = params.receivedBytes;
    if (state !== "completed" && state !== "canceled") return;

    this.pendingDownloads.delete(guid);
    const receipt = buildDownloadReceipt(pending, this.downloadDir, state);
    this.completedDownloads.push(receipt);
    for (;;) {
      const waiter = this.downloadWaiters.shift();
      if (!waiter) break;
      clearTimeout(waiter.timer);
      waiter.resolve(receipt);
    }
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
      this.traffic.recordOutcome(tracked, false, false);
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
        this.traffic.recordOutcome(
          tracked,
          true,
          Boolean(params.canceled),
          typeof params.errorText === "string" ? params.errorText : "loading_failed",
        );
      }
      this.traffic.lastActivityMs = Date.now();
      this.notifyUpdate();
    });

    const onDlBegin = (params: Record<string, unknown>) => this.handleDownloadBegin(params);
    const onDlProg = (params: Record<string, unknown>) => this.handleDownloadProgress(params);
    const offFrameNav = bridge.onAny("Page.frameNavigated", (params, sid) => {
      const frame = params.frame as { id?: string; parentId?: string } | undefined;
      if (!frame || frame.parentId) return;
      const frameId = typeof frame.id === "string" && frame.id.length > 0 ? frame.id : undefined;
      const key = sid ?? bridge.sessionId ?? "";
      if (frameId) this.mainFrameIds.set(key, frameId);
      this.ambientNavSessions.delete(key);
      if (!sid || sid === bridge.sessionId) this.inActionSameDocNavCount = 0;
      this.traffic.resetAmbientState(frameId);
    });
    const offSameDocNav = bridge.on("Page.navigatedWithinDocument", (params) => {
      if (this.isExternalWriterActive?.()) return;
      const frameId = typeof params.frameId === "string" ? params.frameId : undefined;
      if (this.mainFrameId && frameId && frameId !== this.mainFrameId) return;
      if (!this.traffic.isActionActive || ++this.inActionSameDocNavCount >= 2) {
        this.ambientNavSessions.add(bridge.sessionId ?? "");
      }
    });

    this.unsubscribers.push(
      offReq,
      offRes,
      offDone,
      offFail,
      bridge.onAny("Browser.downloadWillBegin", onDlBegin),
      bridge.onAny("Browser.downloadProgress", onDlProg),
      bridge.on("Page.downloadWillBegin", onDlBegin),
      bridge.on("Page.downloadProgress", onDlProg),
      offFrameNav,
      offSameDocNav,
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
