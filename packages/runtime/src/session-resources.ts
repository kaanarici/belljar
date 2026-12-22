// SPDX-License-Identifier: Apache-2.0
import { debuglog } from "node:util";
import type * as Contracts from "@belljar/contracts";
import {
  AUTOMATION,
  getGuardedControlBridge,
  leaseUse,
  type ScreencastFrame,
  type SharedScreencast,
  WriterGate,
} from "@belljar/engine/internal";
import { type CdpSessionBridge, extractCdpBridge } from "./cdp-bridge.ts";
import * as Handoff from "./handoff.ts";
import { dispatchHumanInput, joinLiveView, type LiveViewerHandle, removeLiveViewers } from "./live-view.ts";
import { NetworkCapture } from "./network-capture.ts";
import { redactVaultValue } from "./network-redaction.ts";
import { ProfileRefusedError } from "./profile-storage.ts";
import { normalizeAllowedOrigins } from "./profiles.ts";
import { prepareReceiptEvidence, signPreparedReceiptEvidence } from "./receipts.ts";
import { HeadlessScreencastRecorder, type RecordingVideoExportOptions } from "./recorder.ts";
import * as SessionFiles from "./session-files.ts";

type GuardedControlBridge = NonNullable<ReturnType<typeof getGuardedControlBridge>>;
type ScreencastSink = Parameters<SharedScreencast["addSink"]>[0];

export interface IssueReceiptOptions {
  records: readonly unknown[];
  privateKeyPem: string;
  keyId?: string;
  manifestDigest?: string;
  requireClean?: boolean;
  includeRecording?: boolean;
  settleTimeoutMs?: number;
}

export abstract class SessionResources {
  readonly control: Contracts.BrowserControl;
  protected readonly bridge: CdpSessionBridge | null;
  protected readonly capture: NetworkCapture;
  protected readonly secretVault?: Contracts.SecretResolver;
  protected readonly handoffCtrl: Handoff.HandoffController;
  /** The lease's one write authority (shared with drivers and live input on the same control). */
  readonly writers: WriterGate;
  private readonly recorder: HeadlessScreencastRecorder;
  private readonly unsubscribeControlClose: () => void;
  private readonly profileCleanups: Array<() => void> = [];
  private readonly screencast: SharedScreencast | null;
  private readonly liveViewers = new Set<LiveViewerHandle>();
  protected _humanInteractionSeq = 0;
  protected lastUrl = "";
  protected lastStatus?: number;
  protected closed = false;
  #downloadsReady?: Promise<string | null>;

  constructor(control: Contracts.BrowserControl, secretVault?: Contracts.SecretResolver) {
    this.control = control;
    this.secretVault = secretVault;
    this.bridge = extractCdpBridge(control);
    const allowNetworkToggle = control.role !== "observer" && control.capability !== "read";
    this.writers = getGuardedControlBridge(control)?.writers ?? new WriterGate();
    this.capture = new NetworkCapture(this.bridge, {
      allowNetworkToggle,
      isExternalWriterActive: () => this.writers.paused,
      ...(secretVault ? { secretVault } : {}),
    });
    this.handoffCtrl = new Handoff.HandoffController(control, this.bridge, this.writers);
    this.screencast = getGuardedControlBridge(control)?.screencast ?? null;
    this.recorder = new HeadlessScreencastRecorder(this.screencast, control.leaseId, control.generation);
    this.unsubscribeControlClose = this.bridge
      ? this.bridge.onControlClose(() => {
          this.closed = true;
          removeLiveViewers(this.liveViewers);
          this.recorder.cleanupSync();
          this.capture.close();
        })
      : () => {};
  }

  get humanInteractionSeq(): number {
    return this._humanInteractionSeq;
  }

  get isNetworkDomainEnabled(): boolean {
    return this.capture.isNetworkDomainEnabled;
  }

  recordHumanInteraction(seq?: number): number {
    this._humanInteractionSeq =
      seq !== undefined ? Math.max(this._humanInteractionSeq + 1, seq) : this._humanInteractionSeq + 1;
    return this._humanInteractionSeq;
  }

  get downloadDirectory(): string | null {
    return this.capture.downloads.dir;
  }

  get recordingDirectory(): string | null {
    return this.recorder.tempDirectory;
  }

  /** Single-flight: concurrent callers share one download directory. */
  enableDownloads(): Promise<string | null> {
    this.#downloadsReady ??= (async () => {
      try {
        await this.capture.ensureNetworkEnabled();
        const dir = await this.capture.enableDownloads();
        if (!dir) this.#downloadsReady = undefined;
        return dir;
      } catch (error) {
        this.#downloadsReady = undefined;
        throw error;
      }
    })();
    return this.#downloadsReady;
  }

  protected tabBridge(): GuardedControlBridge {
    const handle = getGuardedControlBridge(this.control);
    if (!handle) throw new Error("Tabs require a CDP-backed browser control");
    return handle;
  }

  /**
   * Forwards one live-view input as the person `writerId` (a live-view grant): it claims or continues that
   * person's interval, carries the turn they saw, and stops between CDP commands once they are fenced.
   */
  async dispatchHumanInput(
    event: Contracts.HandoffInputEvent,
    writer: { id: string; turn?: number },
  ): Promise<{ humanInteractionSeq: number; turn: number }> {
    const { turn } = await dispatchHumanInput(this.control, event, writer);
    return { humanInteractionSeq: this.recordHumanInteraction(), turn };
  }

  /** Joins the control's one shared screencast; refuses past `MAX_LIVE_VIEWERS` (`LiveViewerLimitError`). */
  async addLiveViewer(
    sink: ScreencastSink,
    options: { ttlMs: number; tokenId: string; minFrameIntervalMs?: number },
  ): Promise<LiveViewerHandle> {
    if (this.closed) throw new Error("Runtime session is closed");
    const { ttlMs, ...meta } = options;
    return joinLiveView(this.tabBridge().screencast, this.liveViewers, sink, ttlMs, meta);
  }

  /** Live-view viewers attached and whether the CDP screencast is running for them. */
  get liveViewStatus(): { viewers: number; streaming: boolean } {
    return { viewers: this.liveViewers.size, streaming: this.screencast?.streaming ?? false };
  }

  async liveFrame(): Promise<ScreencastFrame | null> {
    if (this.closed) throw new Error("Runtime session is closed");
    return this.tabBridge().screencast.frame();
  }

  removeLiveViewers(tokenId?: string): void {
    if (tokenId === undefined) removeLiveViewers(this.liveViewers);
    else this.screencast?.removeViewersMatching((meta) => meta.tokenId === tokenId);
  }

  /** The `Cookie` header the browser would send to `url` (httpOnly included), for credentialed replay. */
  async cookieHeader(url: string): Promise<string | undefined> {
    if (!this.bridge) return undefined;
    const { cookies } = await this.bridge.send<{ cookies?: Array<{ name: string; value: string }> }>(
      "Network.getCookies",
      { urls: [url] },
    );
    const header = (cookies ?? []).map((c) => `${c.name}=${c.value}`).join("; ");
    return header || undefined;
  }

  receipts(): Contracts.NetworkReceipt[] {
    return this.control.networkReceipts();
  }

  egressMeteringStats(): Contracts.EgressMeteringStats | null {
    return this.control.egressMeteringStats?.() ?? null;
  }

  protected async sourceUrl(): Promise<string> {
    if (this.lastUrl) return this.lastUrl;
    if (!this.bridge) return this.control.evaluateIsolated<string>("location.href").catch(() => "");
    return this.bridge
      .runReadOnlyProbe<{ url: string; title: string }>({ kind: "page_location" })
      .then((meta) => meta.url)
      .catch(() => "");
  }

  async detectHandoff(): Promise<Contracts.HandoffDetection> {
    const currentStatus = this.control.getLastMainDocumentStatus?.() ?? this.lastStatus;
    if (currentStatus !== undefined) this.lastStatus = currentStatus;
    return this.handoffCtrl.detect(currentStatus);
  }

  handoff(): Handoff.HandoffController {
    return this.handoffCtrl;
  }

  async captureProfileData(allowedOrigins?: readonly string[]): Promise<{
    data: Contracts.ProfileBundleData;
    allowedOrigins: string[];
  }> {
    const state = await this.handoffCtrl.exportState();
    if (!/^https?:/.test(state.url))
      throw new ProfileRefusedError(
        "no_page",
        "Nothing was saved: the session is not on a website. Open the site and sign in first.",
      );
    const resolvedOrigins =
      allowedOrigins && allowedOrigins.length > 0
        ? normalizeAllowedOrigins(allowedOrigins)
        : state.origin && state.origin !== "null"
          ? normalizeAllowedOrigins([state.origin])
          : [];

    let cookies: Contracts.SessionCookieState[] = state.cookies;
    if (this.bridge && resolvedOrigins.length > 0) {
      const res = await this.bridge.send<{
        cookies?: Parameters<typeof Handoff.mapCdpCookiesToPortable>[0];
      }>("Network.getCookies", { urls: resolvedOrigins });
      cookies = Handoff.mapCdpCookiesToPortable(res.cookies);
    }

    const origins: Contracts.ProfileOriginStorage[] = [];
    const includeOrigin =
      state.origin &&
      state.origin !== "null" &&
      (resolvedOrigins.length === 0 || resolvedOrigins.includes(state.origin));
    if (includeOrigin) {
      origins.push({
        origin: state.origin,
        localStorage: { ...state.localStorage },
        ...(Object.keys(state.sessionStorage).length > 0
          ? { sessionStorage: { ...state.sessionStorage } }
          : {}),
        ...(state.indexedDb && state.indexedDb.length > 0 ? { indexedDb: state.indexedDb } : {}),
      });
    }

    return {
      data: { cookies, origins, savedAtMs: Date.now() },
      allowedOrigins: resolvedOrigins,
    };
  }

  async restoreProfileData(
    data: Contracts.ProfileBundleData,
    allowedOrigins?: readonly string[],
  ): Promise<void> {
    using _w = this.writers.enter(AUTOMATION);
    this.bridge?.assertMutation("restoreProfile");
    const allowedSet = allowedOrigins?.length ? new Set(normalizeAllowedOrigins(allowedOrigins)) : null;
    const cookiesToRestore = allowedSet
      ? data.cookies.filter((c) => {
          const cleanDomain = c.domain.replace(/^\./, "").toLowerCase();
          return [...allowedSet].some((origin) => {
            const host = URL.parse(origin)?.hostname.toLowerCase();
            return host !== undefined && (host === cleanDomain || host.endsWith(`.${cleanDomain}`));
          });
        })
      : data.cookies;
    if (this.bridge) await Handoff.setPortableCookies(this.bridge, cookiesToRestore);
    const originsToRestore = allowedSet
      ? data.origins.filter((entry) => allowedSet.has(entry.origin))
      : data.origins;

    for (const entry of originsToRestore) {
      const idbDbs = entry.indexedDb ?? [];
      const hasData =
        Object.keys(entry.localStorage).length ||
        Object.keys(entry.sessionStorage ?? {}).length ||
        idbDbs.length;
      if (!hasData || !this.bridge) continue;
      const script = `${Handoff.buildRestoreWebStorageScript(entry.origin, entry.localStorage, entry.sessionStorage ?? {}, idbDbs)};`;
      const { identifier } = await this.bridge.send<{ identifier?: string }>(
        "Page.addScriptToEvaluateOnNewDocument",
        { source: script },
      );
      if (!identifier) continue;
      let removed = false;
      const offNav = this.bridge.on("Page.frameNavigated", (params) => {
        const frame = params.frame as { url?: string; parentId?: string } | undefined;
        if (removed || !frame?.url || frame.parentId || URL.parse(frame.url)?.origin !== entry.origin) return;
        removed = true;
        offNav();
        void this.bridge
          ?.send("Page.removeScriptToEvaluateOnNewDocument", { identifier })
          .catch(() => debuglog("belljar")("session-resources: Init script removal failed"));
      });
      this.profileCleanups.push(() => {
        removed = true;
        offNav();
      });
    }
  }

  async waitForDownload(timeoutMs = 10_000): Promise<Contracts.DownloadReceipt> {
    const dropUse = leaseUse(this.control).hold();
    try {
      await this.enableDownloads();
      return await this.capture.downloads.wait(timeoutMs);
    } finally {
      dropUse();
    }
  }

  downloads(): Contracts.DownloadReceipt[] {
    return this.capture.downloads.receipts();
  }

  /** Files in the download directory, each with its SHA-256; same-name downloads stay separate entries. */
  listDownloads(): Promise<Contracts.LeaseDownloadEntry[]> {
    return SessionFiles.listDownloads(this.capture.downloads);
  }

  /** A downloaded file's bytes, or (with `destPath`) the path it was atomically written to. */
  downloadFile(filename: string, destPath?: string): Promise<Contracts.DownloadedFile> {
    return SessionFiles.readDownload(this.capture.downloads, filename, destPath);
  }

  /** Stages a file (bytes or a local path) where `upload` steps may read it, up to `MAX_UPLOAD_BYTES`. */
  async uploadFile(filename: string, source: Uint8Array | string): Promise<Contracts.LeaseUploadReceipt> {
    this.bridge?.assertMutation("uploadFile");
    const root = await this.enableDownloads();
    if (!root) throw new Error("uploadFile needs a CDP-backed session");
    return SessionFiles.stageUpload(root, filename, source);
  }

  /** `Page.printToPDF` of the active tab: `%PDF-` checked, page-counted, bounded by `MAX_PDF_BYTES`. */
  pdf(options?: Contracts.PdfOptions): Promise<Contracts.PdfResult> {
    return this.tabBridge().printPdf(options);
  }

  async screenshot(): Promise<Uint8Array> {
    return this.control.screenshot();
  }

  startRecording(options?: Contracts.ScreencastRecordingOptions): Promise<Contracts.RecordingManifest> {
    return this.recorder.start(options);
  }

  stopRecording(): Promise<Contracts.RecordingManifest> {
    return this.recorder.stop();
  }

  exportRecording(destDir: string): Contracts.RecordingManifest {
    return this.recorder.exportTo(destDir);
  }

  recordingManifest(): Contracts.RecordingManifest {
    return this.recorder.manifest();
  }

  recordingStatus(): Promise<Contracts.RecordingManifest> {
    return Promise.resolve(this.recorder.manifest());
  }

  /** On-demand H.264 MP4 of one tab or the whole session; `RecordingExportError` until stopped. */
  exportRecordingVideo(
    destPath: string,
    options?: RecordingVideoExportOptions,
  ): Promise<Contracts.RecordingVideoExport> {
    return this.recorder.exportVideo(destPath, options);
  }

  protected noteTabClosed(targetId: string): void {
    this.recorder.noteTabClosed(targetId);
  }

  async prepareReceiptEvidence(
    options: Contracts.ReceiptPrepareOptions = {},
  ): Promise<Contracts.PreparedReceiptEvidence> {
    await this.capture.waitForInFlightApiRequests(options.settleTimeoutMs ?? 2_000);
    await this.capture.flushPendingBodies(400);
    const pendingApiRequests = this.capture.getInFlightApiRequests();
    const trace = this.control.flightTrace();
    const sourceUrl = await this.sourceUrl();
    const rec = options.includeRecording ? this.recorder.manifest() : undefined;
    const unfinishedResponded = this.capture
      .getUnfinishedRespondedApiCalls()
      .map((r, idx): Contracts.NetworkReceipt => {
        const parsed = URL.parse(r.url);
        return {
          requestId: `responded-unfinished-${idx}`,
          leaseId: this.control.leaseId,
          generation: this.control.generation,
          method: r.method,
          url: r.url,
          origin: parsed?.origin ?? "",
          host: parsed?.hostname ?? "",
          resourceType: r.resourceType === "xhr" ? "xhr" : "fetch",
          status: r.status,
          allowed: false,
          blockedReason: "response_incomplete",
          bytesSent: 0,
          bytesReceived: 0,
          startedAtMs: Date.now(),
          durationMs: 0,
          requestHeaders: {},
          responseHeaders: {},
        };
      });
    const docStatus = this.control.getLastMainDocumentStatus?.() ?? this.lastStatus;
    return prepareReceiptEvidence({
      leaseId: this.control.leaseId,
      generation: this.control.generation,
      principalId: trace.principalId,
      engineVersion: trace.readiness?.engineVersion ?? "unknown",
      engineDigest: trace.readiness?.engineDigest ?? "unknown",
      sourceUrl,
      ...(docStatus !== undefined ? { documentStatus: docStatus } : {}),
      traceOutcome: trace.terminalOutcome,
      networkReceipts: redactVaultValue(
        [...this.control.networkReceipts(), ...unfinishedResponded],
        this.secretVault,
      ),
      apiExchanges: redactVaultValue(this.capture.getApiExchanges(), this.secretVault),
      ...(pendingApiRequests.length > 0
        ? { pendingApiRequests: redactVaultValue(pendingApiRequests, this.secretVault) }
        : {}),
      redactedFields: this.capture.getRedactedFields(),
      ...(rec?.recordingId ? { recording: rec } : {}),
    });
  }

  async issueSignedReceipt(options: IssueReceiptOptions): Promise<Contracts.SignedEvidenceReceipt> {
    const prepared = await this.prepareReceiptEvidence({
      ...(options.includeRecording !== undefined ? { includeRecording: options.includeRecording } : {}),
      ...(options.settleTimeoutMs !== undefined ? { settleTimeoutMs: options.settleTimeoutMs } : {}),
    });
    return signPreparedReceiptEvidence(prepared, {
      records: options.records,
      privateKeyPem: options.privateKeyPem,
      ...(options.keyId ? { keyId: options.keyId } : {}),
      ...(options.manifestDigest ? { manifestDigest: options.manifestDigest } : {}),
      ...(options.requireClean !== undefined ? { requireClean: options.requireClean } : {}),
    });
  }

  flightTrace(): Contracts.FlightTrace {
    return this.control.flightTrace();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.unsubscribeControlClose();
    for (const cleanup of this.profileCleanups.splice(0)) cleanup();
    removeLiveViewers(this.liveViewers);
    await this.recorder.close();
    this.capture.close();
    await this.control.close();
  }
}
