import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CapturedApiExchange, DownloadReceipt } from "@belljar/contracts";
import { redactUrl } from "@belljar/engine";
import type { CdpSessionBridge } from "./cdp-bridge.ts";

const SECRET_HEADER_PATTERN =
  /^(?:authorization|proxy-authorization|cookie|set-cookie)$|(?:token|secret|api[-_]?key|key|session|password|passwd|credential)/i;
const URL_BEARING_HEADER_NAMES = new Set(["location", "referer", "referrer"]);
const SECRET_FIELD_PATTERN =
  /(?:password|passwd|secret|token|api[-_]?key|authorization|cookie|credential|session|ssn|credit[-_]?card)|^(?:key|auth|sig|signature|code|state)$/i;
const AUTH_HEADER_NAMES = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "x-api-key",
  "x-auth-token",
  "x-access-token",
]);

export function redactRecordHeaders(headers: Record<string, string | undefined>): {
  headers: Record<string, string>;
  redacted: string[];
  hasAuthHeader: boolean;
} {
  const out: Record<string, string> = {};
  const redacted: string[] = [];
  let hasAuthHeader = false;
  for (const [rawKey, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    const key = rawKey.toLowerCase();
    if (AUTH_HEADER_NAMES.has(key)) {
      hasAuthHeader = true;
    }
    if (SECRET_HEADER_PATTERN.test(key)) {
      out[key] = "[REDACTED]";
      redacted.push(`header:${key}`);
      continue;
    }
    if (URL_BEARING_HEADER_NAMES.has(key)) {
      const safe = redactUrl(value);
      out[key] = safe;
      if (safe !== value) {
        redacted.push(`header:${key}`);
      }
      continue;
    }
    out[key] = value;
  }
  return { headers: out, redacted, hasAuthHeader };
}

export function sanitizeJsonValue(value: unknown, redactedFields: Set<string>, depth = 0): unknown {
  if (depth > 12 || value === null || value === undefined) return value;
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (let i = 0; i < value.length; i++) {
      const item = value[i];
      out.push(
        item === undefined || typeof item === "function" || typeof item === "symbol"
          ? null
          : sanitizeJsonValue(item, redactedFields, depth + 1),
      );
    }
    return out;
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_FIELD_PATTERN.test(key)) {
        redactedFields.add(`body:${key}`);
        out[key] = "[REDACTED]";
      } else {
        out[key] = sanitizeJsonValue(val, redactedFields, depth + 1);
      }
    }
    return out;
  }
  return value;
}

function sanitizeUrlAndQuery(
  rawUrl: string,
  redactedFields: Set<string>,
): { url: string; origin: string; pathname: string; queryParams: Record<string, string> } {
  try {
    const parsed = new URL(rawUrl);
    const queryParams: Record<string, string> = {};
    const sanitizedSearch = new URLSearchParams();
    for (const [k, v] of parsed.searchParams.entries()) {
      if (SECRET_FIELD_PATTERN.test(k)) {
        redactedFields.add(`query:${k}`);
        queryParams[k] = "[REDACTED]";
        sanitizedSearch.set(k, "[REDACTED]");
      } else {
        queryParams[k] = v;
        sanitizedSearch.set(k, v);
      }
    }
    const qs = sanitizedSearch.toString();
    const cleanUrl = `${parsed.origin}${parsed.pathname}${qs ? `?${qs}` : ""}`;
    return {
      url: cleanUrl,
      origin: parsed.origin,
      pathname: parsed.pathname,
      queryParams,
    };
  } catch {
    return { url: rawUrl, origin: "", pathname: "/", queryParams: {} };
  }
}

const NON_SETTLE_RESOURCE_TYPES = new Set(["eventsource", "websocket", "media", "ping", "beacon"]);
const STREAMING_CONTENT_TYPE_PATTERN = /text\/event-stream|application\/x-ndjson|multipart\/x-mixed-replace/i;
const NON_SETTLE_URL_PATH_PATTERN =
  /(?:^|\/)(?:analytics|telemetry|beacon|collect|metrics|heartbeat|ping|sse|stream|events)(?:\/|$|\?)/i;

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

interface TrackedPendingRequest {
  seq: number;
  requestId: string;
  method: string;
  rawUrl: string;
  origin: string;
  resourceType: string;
  startedAtMs: number;
  requestHeaders: Record<string, string>;
  hasAuthHeader: boolean;
  hasPostData: boolean;
  postData?: string;
  status?: number;
  contentType?: string;
  responseHeaders: Record<string, string>;
  isApiCandidate: boolean;
  isStreaming: boolean;
  isSettleIgnored: boolean;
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

function tryParseJson(raw: string): { ok: true; value: unknown } | { ok: false } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false };
  if (!(trimmed.startsWith("{") || trimmed.startsWith("["))) return { ok: false };
  try {
    return { ok: true, value: JSON.parse(trimmed) };
  } catch {
    return { ok: false };
  }
}

export class NetworkCapture {
  private readonly bridge: CdpSessionBridge | null;
  private readonly inFlight = new Map<string, TrackedPendingRequest>();
  private readonly exchanges: CapturedApiExchange[] = [];
  private readonly redactedFields = new Set<string>();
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
  private lastActivityMs = Date.now();
  private reqSeq = 0;
  private readonly recentCompletions: RecentRequestCompletion[] = [];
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
      this.inFlight.size > 0 ||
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

  get inFlightCount(): number {
    return this.inFlight.size;
  }

  markActionStart(origin?: string): ActionNetworkMark {
    return {
      seq: this.reqSeq,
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
    if (!filter) return this.inFlight.size > 0;
    for (const req of this.inFlight.values()) {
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
    return this.lastActivityMs;
  }

  get downloadDirectory(): string | null {
    return this.downloadDir;
  }

  getRedactedFields(): string[] {
    return [...this.redactedFields].sort();
  }

  getApiExchanges(sinceIndex = 0): CapturedApiExchange[] {
    return this.exchanges.slice(sinceIndex);
  }

  getExchangeCount(): number {
    return this.exchanges.length;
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
    for (const req of this.inFlight.values()) {
      if (sinceSeq !== undefined && (req.seq <= sinceSeq || req.isStreaming || req.isSettleIgnored)) {
        continue;
      }
      if (req.isApiCandidate && req.status === undefined) {
        const { url } = sanitizeUrlAndQuery(req.rawUrl, this.redactedFields);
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
    for (const req of this.inFlight.values()) {
      if (req.isApiCandidate && req.status !== undefined) {
        const { url } = sanitizeUrlAndQuery(req.rawUrl, this.redactedFields);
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
    while (Date.now() <= deadline) {
      let hasInFlightApi = false;
      for (const req of this.inFlight.values()) {
        if (req.isApiCandidate) {
          hasInFlightApi = true;
          break;
        }
      }
      if (!hasInFlightApi) {
        await this.flushPendingBodies(Math.min(400, Math.max(50, deadline - Date.now())));
        return true;
      }
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    await this.flushPendingBodies(150);
    return false;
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
    while (Date.now() <= deadline) {
      if (!filter) {
        if (this.inFlight.size === 0 && Date.now() - this.lastActivityMs >= idleMs) {
          await this.flushPendingBodies(Math.min(300, Math.max(50, deadline - Date.now())));
          return true;
        }
      } else if (!this.hasPendingSettleRequests(filter)) {
        const lastRelevantMs = this.getLastRelevantCompletionMs(filter);
        if (lastRelevantMs === 0 || Date.now() - lastRelevantMs >= idleMs) {
          await this.flushPendingBodies(Math.min(300, Math.max(50, deadline - Date.now())));
          return true;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    return false;
  }

  private attachListeners(bridge: CdpSessionBridge): void {
    const offReq = bridge.on("Network.requestWillBeSent", (params) => {
      const requestId = typeof params.requestId === "string" ? params.requestId : "";
      const req = params.request as
        | {
            url?: string;
            method?: string;
            headers?: Record<string, string>;
            hasPostData?: boolean;
            postData?: string;
          }
        | undefined;
      if (!requestId || !req?.url) return;
      if (req.url.startsWith("data:") || req.url.startsWith("blob:")) return;

      const resourceType = String(params.type ?? "Other").toLowerCase();
      const { headers, redacted, hasAuthHeader } = redactRecordHeaders(req.headers ?? {});
      for (const field of redacted) this.redactedFields.add(field);

      let parsedOrigin = "";
      let parsedPath = "";
      try {
        const parsed = new URL(req.url);
        parsedOrigin = parsed.origin;
        parsedPath = parsed.pathname;
      } catch {
        // ignore invalid URL
      }

      const acceptHeader = headers.accept ?? "";
      const isStreaming =
        resourceType === "eventsource" ||
        resourceType === "websocket" ||
        STREAMING_CONTENT_TYPE_PATTERN.test(acceptHeader);
      const isSettleIgnored =
        isStreaming ||
        NON_SETTLE_RESOURCE_TYPES.has(resourceType) ||
        NON_SETTLE_URL_PATH_PATTERN.test(parsedPath);

      this.reqSeq += 1;
      this.lastActivityMs = Date.now();
      this.inFlight.set(requestId, {
        seq: this.reqSeq,
        requestId,
        method: (req.method ?? "GET").toUpperCase(),
        rawUrl: req.url,
        origin: parsedOrigin,
        resourceType,
        startedAtMs: Date.now(),
        requestHeaders: headers,
        hasAuthHeader,
        hasPostData: Boolean(req.hasPostData),
        ...(typeof req.postData === "string" ? { postData: req.postData } : {}),
        responseHeaders: {},
        isApiCandidate: resourceType === "xhr" || resourceType === "fetch",
        isStreaming,
        isSettleIgnored,
      });
    });

    const offRes = bridge.on("Network.responseReceived", (params) => {
      const requestId = typeof params.requestId === "string" ? params.requestId : "";
      const tracked = this.inFlight.get(requestId);
      const res = params.response as
        | { status?: number; headers?: Record<string, string>; mimeType?: string }
        | undefined;
      if (!tracked || !res) return;

      const { headers, redacted } = redactRecordHeaders(res.headers ?? {});
      for (const field of redacted) this.redactedFields.add(field);

      const contentType = headers["content-type"] ?? res.mimeType ?? "";
      tracked.status = res.status;
      tracked.responseHeaders = headers;
      tracked.contentType = contentType;
      if (STREAMING_CONTENT_TYPE_PATTERN.test(contentType)) {
        tracked.isStreaming = true;
        tracked.isSettleIgnored = true;
      }
      if (contentType.toLowerCase().includes("json")) {
        tracked.isApiCandidate = true;
      }
      this.lastActivityMs = Date.now();
    });

    const offDone = bridge.on("Network.loadingFinished", (params) => {
      const requestId = typeof params.requestId === "string" ? params.requestId : "";
      const tracked = this.inFlight.get(requestId);
      if (!tracked) return;
      this.inFlight.delete(requestId);
      this.recordCompletion(tracked);
      this.lastActivityMs = Date.now();

      if (!tracked.isApiCandidate || this.closed) return;
      const encodedLen = typeof params.encodedDataLength === "number" ? params.encodedDataLength : 0;
      const task = this.captureExchangeBodies(bridge, tracked, encodedLen).catch(() => {});
      this.pendingReads.add(task);
      void task.finally(() => this.pendingReads.delete(task));
    });

    const offFail = bridge.on("Network.loadingFailed", (params) => {
      const requestId = typeof params.requestId === "string" ? params.requestId : "";
      const tracked = this.inFlight.get(requestId);
      if (tracked) {
        this.inFlight.delete(requestId);
        this.recordCompletion(tracked);
      }
      this.lastActivityMs = Date.now();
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

  private async captureExchangeBodies(
    bridge: CdpSessionBridge,
    tracked: TrackedPendingRequest,
    encodedLen: number,
  ): Promise<void> {
    let rawResponseBody = "";
    try {
      const resBody = await bridge.send<{ body?: string; base64Encoded?: boolean }>(
        "Network.getResponseBody",
        { requestId: tracked.requestId },
      );
      if (typeof resBody.body === "string") {
        rawResponseBody = resBody.base64Encoded
          ? Buffer.from(resBody.body, "base64").toString("utf8")
          : resBody.body;
      }
    } catch {
      // Body may be unavailable for empty 204/304 or redirected responses.
    }

    let rawRequestBody = tracked.postData;
    if (tracked.hasPostData && !rawRequestBody) {
      try {
        const postRes = await bridge.send<{ postData?: string }>("Network.getRequestPostData", {
          requestId: tracked.requestId,
        });
        rawRequestBody = postRes.postData;
      } catch {
        // ignore
      }
    }

    const parsedResponse = tryParseJson(rawResponseBody);
    const isJson = (tracked.contentType ?? "").toLowerCase().includes("json") || parsedResponse.ok;
    if (!isJson && tracked.resourceType !== "xhr" && tracked.resourceType !== "fetch") {
      return;
    }

    const sanitizedResponse = parsedResponse.ok
      ? sanitizeJsonValue(parsedResponse.value, this.redactedFields)
      : rawResponseBody.length > 0
        ? rawResponseBody.slice(0, 4_096)
        : undefined;

    let sanitizedRequest: unknown;
    if (rawRequestBody) {
      const parsedReq = tryParseJson(rawRequestBody);
      sanitizedRequest = parsedReq.ok
        ? sanitizeJsonValue(parsedReq.value, this.redactedFields)
        : rawRequestBody.slice(0, 2_048);
    }

    const { url, origin, pathname, queryParams } = sanitizeUrlAndQuery(tracked.rawUrl, this.redactedFields);
    const status = tracked.status ?? 0;

    this.exchanges.push({
      requestId: tracked.requestId,
      method: tracked.method,
      url,
      origin,
      pathname,
      queryParams,
      status,
      contentType: tracked.contentType ?? "application/octet-stream",
      requestHeaders: tracked.requestHeaders,
      responseHeaders: tracked.responseHeaders,
      ...(sanitizedRequest !== undefined ? { requestBody: sanitizedRequest } : {}),
      ...(sanitizedResponse !== undefined ? { responseBody: sanitizedResponse } : {}),
      responseBytes: rawResponseBody ? Buffer.byteLength(rawResponseBody, "utf8") : encodedLen,
      durationMs: Math.max(0, Date.now() - tracked.startedAtMs),
      authRequired: tracked.hasAuthHeader || status === 401 || status === 403,
      capturedAtMs: Date.now(),
    });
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
    if (this.downloadDir) {
      try {
        rmSync(this.downloadDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  }
}
