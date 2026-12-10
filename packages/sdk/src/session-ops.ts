// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import {
  type ActionRefusalReason,
  type ActionStep,
  type ActOptions,
  type ActReceipt,
  attachSnapshotHelpers,
  type BatchActionReceipt,
  type BatchRunOptions,
  type CapturedApiExchange,
  type DownloadReceipt,
  type EgressMeteringStats,
  EgressRefusedError,
  type ExportedApiSpec,
  type FlightTrace,
  type HandoffDetection,
  type HandoffEvent,
  type HandoffReason,
  type HandoffState,
  type JavaScriptDialogEvent,
  type JavaScriptDialogPolicy,
  type NavigateOptions,
  type NavigateResult,
  type NetworkReceipt,
  type PageSnapshot,
  type PortableSessionState,
  type ProfileBundleData,
  type RecordingManifest,
  type ScreencastRecordingOptions,
  type ScriptOptions,
  type ScriptResult,
  type SignedEvidenceReceipt,
  type SnapshotOptions,
  type TabInfo,
} from "@belljar/contracts";
import {
  ActionRefusalError,
  executeSandboxedScript,
  type HandoffController,
  type IssueReceiptOptions,
  type RuntimeSession,
  type SessionTraceHandle,
  type SessionTraceOptions,
  signPreparedReceiptEvidence,
  toWebMcpTools,
  type WatchEvent,
  type WatchOptions,
  watchSession,
} from "@belljar/runtime";
import {
  type RemoteBrowserControl,
  RemoteHttpError,
  UnsupportedRemoteOperationError,
} from "./remote-provider.ts";

export type SessionHandoff = Pick<
  HandoffController,
  "state" | "events" | "detect" | "exportState" | "importState" | "pause" | "resume"
>;

export interface SessionOpsFacade {
  readonly isRemote: boolean;
  readonly downloadDirectory: string | null;
  readonly recordingDirectory: string | null;
  readonly humanInteractionSeq: number;
  readonly latestSnapshotId: number;
  readonly isNetworkDomainEnabled: boolean;
  goto(url: string, options?: NavigateOptions): Promise<NavigateResult>;
  snapshot(options?: SnapshotOptions): Promise<PageSnapshot>;
  dialogs(): JavaScriptDialogEvent[];
  setDialogPolicy(policy: JavaScriptDialogPolicy): void;
  cookieHeader(url: string): Promise<string | undefined>;
  watch(options?: WatchOptions): AsyncGenerator<WatchEvent, void, void>;
  startTraceRecording(options?: SessionTraceOptions): SessionTraceHandle;
  tabs(): Promise<TabInfo[]>;
  openTab(url?: string): Promise<TabInfo>;
  switchTab(targetId: string): Promise<TabInfo>;
  closeTab(targetId: string): Promise<void>;
  act(step: ActionStep, options?: ActOptions): Promise<ActReceipt>;
  run(steps: readonly ActionStep[], options?: BatchRunOptions): Promise<BatchActionReceipt>;
  script<T = unknown>(code: string, options?: ScriptOptions): Promise<ScriptResult<T>>;
  receipts(): NetworkReceipt[];
  egressMeteringStats(): EgressMeteringStats | null;
  apiExchanges(): CapturedApiExchange[];
  exportApiSpec(): Promise<ExportedApiSpec>;
  detectHandoff(): Promise<HandoffDetection>;
  handoff(): SessionHandoff;
  enableDownloads(): Promise<string | null>;
  waitForDownload(timeoutMs?: number): Promise<DownloadReceipt>;
  downloads(): DownloadReceipt[];
  screenshot(): Promise<Uint8Array>;
  startRecording(options?: ScreencastRecordingOptions): Promise<RecordingManifest>;
  stopRecording(): Promise<RecordingManifest>;
  exportRecording(destDir: string): RecordingManifest;
  recordingManifest(): RecordingManifest;
  issueSignedReceipt(options: IssueReceiptOptions): Promise<SignedEvidenceReceipt>;
  flightTrace(): FlightTrace;
  captureProfileData(allowedOrigins?: readonly string[]): Promise<{
    data: ProfileBundleData;
    allowedOrigins: string[];
  }>;
  restoreProfileData(data: ProfileBundleData, allowedOrigins?: readonly string[]): Promise<void>;
  recordHumanInteraction(seq?: number): number;
  syncHumanInteractionSeq(seq: number): number;
  setHumanHandoffActive(active: boolean): void;
  close(): Promise<void>;
}

export function createLocalSessionOps(runtime: RuntimeSession): SessionOpsFacade {
  return {
    isRemote: false,
    get downloadDirectory() {
      return runtime.downloadDirectory;
    },
    get recordingDirectory() {
      return runtime.recordingDirectory;
    },
    get humanInteractionSeq() {
      return runtime.humanInteractionSeq;
    },
    get latestSnapshotId() {
      return runtime.latestSnapshotId;
    },
    get isNetworkDomainEnabled() {
      return runtime.isNetworkDomainEnabled;
    },
    goto: (url, options) => runtime.goto(url, options),
    snapshot: (options) => runtime.snapshot(options),
    dialogs: () => runtime.dialogs(),
    setDialogPolicy: (policy) => runtime.setDialogPolicy(policy),
    cookieHeader: (url) => runtime.cookieHeader(url),
    watch: (options) => runtime.watch(options),
    startTraceRecording: (options) => runtime.startTraceRecording(options),
    tabs: () => runtime.tabs(),
    openTab: (url) => runtime.openTab(url),
    switchTab: (targetId) => runtime.switchTab(targetId),
    closeTab: (targetId) => runtime.closeTab(targetId),
    act: (step, options) => runtime.act(step, options),
    run: (steps, options) => runtime.run(steps, options),
    script: (code, options) => runtime.script(code, options),
    receipts: () => runtime.receipts(),
    egressMeteringStats: () => runtime.egressMeteringStats(),
    apiExchanges: () => runtime.apiExchanges(),
    exportApiSpec: () => runtime.exportApiSpec(),
    detectHandoff: () => runtime.detectHandoff(),
    handoff: () => runtime.handoff(),
    enableDownloads: () => runtime.enableDownloads(),
    waitForDownload: (timeoutMs) => runtime.waitForDownload(timeoutMs),
    downloads: () => runtime.downloads(),
    screenshot: () => runtime.screenshot(),
    startRecording: (options) => runtime.startRecording(options),
    stopRecording: () => runtime.stopRecording(),
    exportRecording: (destDir) => runtime.exportRecording(destDir),
    recordingManifest: () => runtime.recordingManifest(),
    issueSignedReceipt: (options) => runtime.issueSignedReceipt(options),
    flightTrace: () => runtime.flightTrace(),
    captureProfileData: (allowedOrigins) => runtime.captureProfileData(allowedOrigins),
    restoreProfileData: (data, allowedOrigins) => runtime.restoreProfileData(data, allowedOrigins),
    recordHumanInteraction: (seq) => runtime.recordHumanInteraction(seq),
    syncHumanInteractionSeq: (seq) => runtime.syncHumanInteractionSeq(seq),
    setHumanHandoffActive: (active) => runtime.setHumanHandoffActive(active),
    close: () => runtime.close(),
  };
}

class RemoteHandoffController implements SessionHandoff {
  private readonly control: RemoteBrowserControl;
  private cachedState: HandoffState;
  private cachedEvents: HandoffEvent[] = [];

  constructor(control: RemoteBrowserControl) {
    this.control = control;
    this.cachedState = control.meta.handoffState;
    if (control.meta.recentHandoffEvents) {
      this.cachedEvents = [...control.meta.recentHandoffEvents];
    }
  }

  private syncMeta(): void {
    this.cachedState = this.control.meta.handoffState;
    if (this.control.meta.recentHandoffEvents) {
      this.cachedEvents = [...this.control.meta.recentHandoffEvents];
    }
  }

  get state(): HandoffState {
    this.syncMeta();
    return this.cachedState;
  }

  events(): HandoffEvent[] {
    this.syncMeta();
    return [...this.cachedEvents];
  }

  async detect(): Promise<HandoffDetection> {
    const reply = await this.control.callOp("handoffDetect", {});
    this.syncMeta();
    return reply.value;
  }

  async exportState(): Promise<PortableSessionState> {
    const reply = await this.control.callOp("handoffExport", {});
    this.syncMeta();
    return reply.value;
  }

  async importState(state: PortableSessionState): Promise<void> {
    await this.control.callOp("handoffImport", { state }, randomUUID());
    this.syncMeta();
  }

  async pause(reason: HandoffReason = "manual"): Promise<{
    state: HandoffState;
    sessionState: PortableSessionState;
  }> {
    const reply = await this.control.callOp("handoffPause", { reason }, randomUUID());
    this.syncMeta();
    return reply.value;
  }

  async resume(updatedState?: PortableSessionState): Promise<{ state: HandoffState }> {
    const reply = await this.control.callOp(
      "handoffResume",
      updatedState ? { updatedState } : {},
      randomUUID(),
    );
    this.syncMeta();
    return reply.value;
  }
}

export function createRemoteSessionOps(control: RemoteBrowserControl): SessionOpsFacade {
  const remoteHandoff = new RemoteHandoffController(control);
  let lastApiExchanges: CapturedApiExchange[] = [];

  const ops: SessionOpsFacade = {
    isRemote: true,
    get downloadDirectory() {
      return null;
    },
    get recordingDirectory() {
      return null;
    },
    get humanInteractionSeq() {
      return control.meta.humanInteractionSeq;
    },
    get latestSnapshotId() {
      return control.meta.latestSnapshotId;
    },
    get isNetworkDomainEnabled() {
      return control.meta.networkEnabled;
    },
    async goto(url, options) {
      let wireOptions: Omit<NavigateOptions, "signal"> | undefined;
      if (options) {
        const { signal: _signal, ...rest } = options;
        if (Object.keys(rest).length > 0) wireOptions = rest;
      }
      const reply = await control.callOp(
        "goto",
        { url, ...(wireOptions ? { options: wireOptions } : {}) },
        randomUUID(),
      );
      return reply.value;
    },
    async snapshot(options = {}) {
      const reply = await control.callOp("snapshot", options, randomUUID());
      return attachSnapshotHelpers(reply.value);
    },
    dialogs() {
      throw new UnsupportedRemoteOperationError("dialogs");
    },
    setDialogPolicy() {
      throw new UnsupportedRemoteOperationError("setDialogPolicy");
    },
    async cookieHeader() {
      throw new UnsupportedRemoteOperationError("cookieHeader");
    },
    // The daemon's snapshot op advances the agent's snapshot id and diff baseline, which would turn pinned
    // acts stale, so remote watch refuses until the wire has a read-only snapshot op.
    watch(options) {
      const refusal = new Error(
        "watch() is not supported on remote sessions: it would invalidate pinned snapshot ids",
      );
      return watchSession({ snapshot: () => Promise.reject(refusal) }, options);
    },
    startTraceRecording() {
      throw new UnsupportedRemoteOperationError("startTraceRecording");
    },
    async tabs() {
      return (await control.callOp("tabList", {})).value;
    },
    async openTab(url) {
      try {
        return (await control.callOp("tabOpen", url !== undefined ? { url } : {}, randomUUID())).value;
      } catch (error) {
        if (url !== undefined && error instanceof RemoteHttpError && error.code === "egress_refused") {
          throw new EgressRefusedError(url, error.reason ?? "origin_not_allowed");
        }
        throw error;
      }
    },
    async switchTab(targetId) {
      return (await control.callOp("tabSwitch", { targetId }, randomUUID())).value;
    },
    async closeTab(targetId) {
      await control.callOp("tabClose", { targetId }, randomUUID());
    },
    async act(step, options) {
      let wireOptions: Omit<ActOptions, "signal"> | undefined;
      if (options) {
        const { signal: _signal, ...rest } = options;
        wireOptions = { ...rest, throwOnRefusal: false };
      }
      const key = options?.idempotencyKey ?? randomUUID();
      const reply = await control.callOp(
        "act",
        { step, ...(wireOptions ? { options: wireOptions } : {}) },
        key,
      );
      if (reply.value.snapshot) {
        reply.value.snapshot = attachSnapshotHelpers(reply.value.snapshot);
      }
      if (options?.throwOnRefusal && reply.value.effect === "refused") {
        const reason = (reply.value.evidence.reason ?? "target_not_found") as ActionRefusalReason;
        throw new ActionRefusalError(reason, reply.value.error ?? `Action refused (${reason})`);
      }
      return reply.value;
    },
    async run(steps, options) {
      let wireOptions: Omit<BatchRunOptions, "signal"> | undefined;
      if (options) {
        const { signal: _signal, ...rest } = options;
        wireOptions = { ...rest, throwOnRefusal: false };
      }
      const key = options?.idempotencyKey ?? randomUUID();
      const reply = await control.callOp(
        "run",
        { steps, ...(wireOptions ? { options: wireOptions } : {}) },
        key,
      );
      lastApiExchanges = reply.value.apiExchanges ?? [];
      if (reply.value.snapshot) {
        reply.value.snapshot = attachSnapshotHelpers(reply.value.snapshot);
      }
      if (options?.throwOnRefusal && reply.value.effect === "refused") {
        const reason = (reply.value.evidence?.reason ?? "target_not_found") as ActionRefusalReason;
        throw new ActionRefusalError(reason, reply.value.detail ?? `Batch refused (${reason})`);
      }
      return reply.value;
    },
    // Run script strictly in the caller's own trust domain (never inside the shared daemon).
    script: (code, options) => executeSandboxedScript(ops, code, options),
    receipts: () => control.networkReceipts(),
    egressMeteringStats: () => null,
    apiExchanges: () => [...lastApiExchanges],
    async exportApiSpec() {
      const reply = await control.callOp("exportApiSpec", {});
      const spec: ExportedApiSpec = {
        ...reply.value,
        toWebMcpTools: () => toWebMcpTools(reply.value),
      };
      return spec;
    },
    async detectHandoff() {
      const reply = await control.callOp("handoffDetect", {});
      return reply.value;
    },
    handoff: () => remoteHandoff,
    async enableDownloads() {
      throw new UnsupportedRemoteOperationError("enableDownloads");
    },
    async waitForDownload() {
      throw new UnsupportedRemoteOperationError("waitForDownload");
    },
    downloads: () => [],
    screenshot: () => control.screenshot(),
    async startRecording() {
      throw new UnsupportedRemoteOperationError("startRecording");
    },
    async stopRecording() {
      throw new UnsupportedRemoteOperationError("stopRecording");
    },
    exportRecording() {
      throw new UnsupportedRemoteOperationError("exportRecording");
    },
    recordingManifest() {
      throw new UnsupportedRemoteOperationError("recordingManifest");
    },
    async issueSignedReceipt(options) {
      // Strictly client-side Ed25519 signing: privateKeyPem & caller records NEVER cross the wire!
      const preparedReply = await control.callOp("prepareReceipt", {
        ...(options.includeRecording !== undefined ? { includeRecording: options.includeRecording } : {}),
        ...(options.settleTimeoutMs !== undefined ? { settleTimeoutMs: options.settleTimeoutMs } : {}),
      });
      return signPreparedReceiptEvidence(preparedReply.value, {
        records: options.records,
        privateKeyPem: options.privateKeyPem,
        ...(options.keyId ? { keyId: options.keyId } : {}),
        ...(options.manifestDigest ? { manifestDigest: options.manifestDigest } : {}),
        ...(options.requireClean !== undefined ? { requireClean: options.requireClean } : {}),
      });
    },
    flightTrace: () => control.flightTrace(),
    async captureProfileData() {
      throw new UnsupportedRemoteOperationError("captureProfileData");
    },
    async restoreProfileData() {
      throw new UnsupportedRemoteOperationError("restoreProfileData");
    },
    recordHumanInteraction: () => control.meta.humanInteractionSeq,
    syncHumanInteractionSeq: () => control.meta.humanInteractionSeq,
    setHumanHandoffActive: () => {},
    close: () => control.close(),
  };
  return ops;
}
