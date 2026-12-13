// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import type * as Contracts from "@belljar/contracts";
import { attachSnapshotHelpers, EgressRefusedError } from "@belljar/contracts";
import {
  ActionRefusalError,
  executeSandboxedScript,
  type HandoffController,
  type IssueReceiptOptions,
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
} from "./remote-control.ts";

export type SessionHandoff = Pick<
  HandoffController,
  "state" | "events" | "detect" | "exportState" | "importState" | "pause" | "resume" | "cancel"
>;

export interface SessionOpsFacade {
  readonly isRemote: boolean;
  readonly downloadDirectory: string | null;
  readonly recordingDirectory: string | null;
  readonly humanInteractionSeq: number;
  readonly latestSnapshotId: number;
  readonly isNetworkDomainEnabled: boolean;
  goto(url: string, options?: Contracts.NavigateOptions): Promise<Contracts.NavigateResult>;
  snapshot(options?: Contracts.SnapshotOptions): Promise<Contracts.PageSnapshot>;
  dialogs(): Contracts.JavaScriptDialogEvent[];
  setDialogPolicy(policy: Contracts.JavaScriptDialogPolicy): void;
  cookieHeader(url: string): Promise<string | undefined>;
  watch(options?: WatchOptions): AsyncGenerator<WatchEvent, void, void>;
  startTraceRecording(options?: SessionTraceOptions): SessionTraceHandle;
  tabs(): Promise<Contracts.TabInfo[]>;
  openTab(url?: string): Promise<Contracts.TabInfo>;
  switchTab(targetId: string): Promise<Contracts.TabInfo>;
  closeTab(targetId: string): Promise<void>;
  act(step: Contracts.ActionStep, options?: Contracts.ActOptions): Promise<Contracts.ActReceipt>;
  run(
    steps: readonly Contracts.ActionStep[],
    options?: Contracts.BatchRunOptions,
  ): Promise<Contracts.BatchActionReceipt>;
  script<T = unknown>(code: string, options?: Contracts.ScriptOptions): Promise<Contracts.ScriptResult<T>>;
  receipts(): Contracts.NetworkReceipt[];
  egressMeteringStats(): Contracts.EgressMeteringStats | null;
  apiExchanges(): Contracts.CapturedApiExchange[];
  exportApiSpec(): Promise<Contracts.ExportedApiSpec>;
  detectHandoff(): Promise<Contracts.HandoffDetection>;
  handoff(): SessionHandoff;
  enableDownloads(): Promise<string | null>;
  waitForDownload(timeoutMs?: number): Promise<Contracts.DownloadReceipt>;
  downloads(): Contracts.DownloadReceipt[];
  screenshot(): Promise<Uint8Array>;
  startRecording(options?: Contracts.ScreencastRecordingOptions): Promise<Contracts.RecordingManifest>;
  stopRecording(): Promise<Contracts.RecordingManifest>;
  exportRecording(destDir: string): Contracts.RecordingManifest;
  recordingManifest(): Contracts.RecordingManifest;
  issueSignedReceipt(options: IssueReceiptOptions): Promise<Contracts.SignedEvidenceReceipt>;
  flightTrace(): Contracts.FlightTrace;
  captureProfileData(allowedOrigins?: readonly string[]): Promise<{
    data: Contracts.ProfileBundleData;
    allowedOrigins: string[];
  }>;
  restoreProfileData(data: Contracts.ProfileBundleData, allowedOrigins?: readonly string[]): Promise<void>;
  recordHumanInteraction(seq?: number): number;
  close(): Promise<void>;
}

class RemoteHandoffController implements SessionHandoff {
  constructor(private readonly control: RemoteBrowserControl) {}

  get state(): Contracts.HandoffState {
    return this.control.meta.handoffState;
  }

  events(): Contracts.HandoffEvent[] {
    return [...(this.control.meta.recentHandoffEvents ?? [])];
  }

  async detect(): Promise<Contracts.HandoffDetection> {
    const reply = await this.control.callOp("handoffDetect", {});
    return reply.value;
  }

  async exportState(): Promise<Contracts.PortableSessionState> {
    const reply = await this.control.callOp("handoffExport", {});
    return reply.value;
  }

  async importState(state: Contracts.PortableSessionState): Promise<void> {
    await this.control.callOp("handoffImport", { state }, randomUUID());
  }

  async pause(reason: Contracts.HandoffReason = "manual"): Promise<{ state: Contracts.HandoffState }> {
    const reply = await this.control.callOp("handoffPause", { reason }, randomUUID());
    return reply.value;
  }

  async resume(updatedState?: Contracts.PortableSessionState): Promise<{ state: Contracts.HandoffState }> {
    const reply = await this.control.callOp(
      "handoffResume",
      updatedState ? { updatedState } : {},
      randomUUID(),
    );
    return reply.value;
  }

  async cancel(): Promise<{ state: Contracts.HandoffState }> {
    const reply = await this.control.callOp("handoffCancel", {}, randomUUID());
    return reply.value;
  }
}

function remoteActions(
  control: RemoteBrowserControl,
  setExchanges: (exchanges: Contracts.CapturedApiExchange[]) => void,
): Pick<SessionOpsFacade, "act" | "run"> {
  return {
    async act(step, options) {
      let wireOptions: Omit<Contracts.ActOptions, "signal"> | undefined;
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
        const reason = (reply.value.evidence.reason ?? "target_not_found") as Contracts.ActionRefusalReason;
        throw new ActionRefusalError(reason, reply.value.error ?? `Action refused (${reason})`);
      }
      return reply.value;
    },
    async run(steps, options) {
      let wireOptions: Omit<Contracts.BatchRunOptions, "signal"> | undefined;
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
      setExchanges(reply.value.apiExchanges ?? []);
      if (reply.value.snapshot) {
        reply.value.snapshot = attachSnapshotHelpers(reply.value.snapshot);
      }
      if (options?.throwOnRefusal && reply.value.effect === "refused") {
        const reason = (reply.value.evidence?.reason ?? "target_not_found") as Contracts.ActionRefusalReason;
        throw new ActionRefusalError(reason, reply.value.detail ?? `Batch refused (${reason})`);
      }
      return reply.value;
    },
  };
}

export function createRemoteSessionOps(control: RemoteBrowserControl): SessionOpsFacade {
  const remoteHandoff = new RemoteHandoffController(control);
  let lastApiExchanges: Contracts.CapturedApiExchange[] = [];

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
      let wireOptions: Omit<Contracts.NavigateOptions, "signal"> | undefined;
      if (options) {
        const { signal: _signal, ...rest } = options;
        if (Object.keys(rest).length > 0) wireOptions = rest;
      }
      return control.navigate(url, wireOptions);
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
    ...remoteActions(control, (exchanges) => {
      lastApiExchanges = exchanges;
    }),
    // Run script strictly in the caller's own trust domain (never inside the shared daemon).
    script: (code, options) => executeSandboxedScript(ops, code, options),
    receipts: () => control.networkReceipts(),
    egressMeteringStats: () => null,
    apiExchanges: () => {
      const stateExchanges = control.apiExchanges();
      if (stateExchanges.length === 0) return [...lastApiExchanges];
      if (lastApiExchanges.length === 0) return stateExchanges;
      const seen = new Set(stateExchanges.map((ex) => ex.requestId));
      const extra = lastApiExchanges.filter((ex) => !seen.has(ex.requestId));
      return extra.length > 0 ? [...stateExchanges, ...extra] : stateExchanges;
    },
    async exportApiSpec() {
      const reply = await control.callOp("exportApiSpec", {});
      const spec: Contracts.ExportedApiSpec = {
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
    close: () => control.close(),
  };
  return ops;
}
