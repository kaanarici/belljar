// SPDX-License-Identifier: Apache-2.0

import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, rmSync } from "node:fs";
import { open } from "node:fs/promises";
import { dirname } from "node:path";
import { debuglog } from "node:util";
import type * as Contracts from "@belljar/contracts";
import {
  attachSnapshotHelpers,
  CATALOG_VERSION,
  type CatalogInputMap,
  type CatalogOpName,
  type CatalogOutputMap,
  type CatalogTransport,
  EgressRefusedError,
  streamWatchCatalog,
  toWireSnapshotOptions,
} from "@belljar/contracts";
import type { ListLeaseTracesReply } from "@belljar/contracts/traces";
import {
  ActionRefusalError,
  executeSandboxedScript,
  type HandoffController,
  type IssueReceiptOptions,
  RECORDING_EXPORT_ERROR_CODES,
  RecordingExportError,
  type SessionTraceHandle,
  type SessionTraceOptions,
  signPreparedReceiptEvidence,
  toWebMcpTools,
  type WatchEvent,
  type WatchOptions,
} from "@belljar/runtime";
import { CatalogClient } from "./generated/catalog-client.ts";
import {
  type RemoteBrowserControl,
  RemoteHttpError,
  UnsupportedRemoteOperationError,
} from "./remote-control.ts";
import { downloadRemoteFile, listRemoteDownloads, uploadRemoteFile } from "./remote-files.ts";
import {
  type DownloadedLeaseTrace,
  type DownloadTraceOptions,
  downloadRemoteLeaseTrace,
  listRemoteLeaseTraces,
  startRemoteTraceRecording,
} from "./remote-trace.ts";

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
  snapshot(
    options?: Contracts.SnapshotOptions & Contracts.SnapshotCatalogInput,
  ): Promise<Contracts.PageSnapshot>;
  watchPoll(options?: Contracts.WatchCatalogInput): Promise<Contracts.WatchCatalogResult>;
  dialogs(): Contracts.JavaScriptDialogEvent[] | Promise<Contracts.JavaScriptDialogEvent[]>;
  setDialogPolicy(
    policy: Contracts.JavaScriptDialogPolicy | Contracts.JavaScriptDialogDecision,
  ): Promise<void>;
  /** Generation of an unspent one-shot dialog accept (`setDialogPolicy({ accept: true, once: true })`), or null. */
  armedOneShotDialogGen(): number | null;
  /** Reverts one-shot `gen` to dismiss if it is still unspent; never touches a persistent or newer policy. */
  expireOneShotDialog(gen: number): Promise<void>;
  cookieHeader(url: string): Promise<string | undefined>;
  watch(options?: WatchOptions): AsyncGenerator<WatchEvent, void, void>;
  startTraceRecording(options?: SessionTraceOptions): SessionTraceHandle;
  listTraces(): Promise<ListLeaseTracesReply>;
  downloadTrace(
    traceId: string,
    destPath?: string,
    options?: DownloadTraceOptions,
  ): Promise<DownloadedLeaseTrace>;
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
  listDownloads(): Promise<Contracts.LeaseDownloadEntry[]>;
  downloadFile(filename: string, destPath?: string): Promise<Contracts.DownloadedFile>;
  uploadFile(filename: string, source: Uint8Array | string): Promise<Contracts.LeaseUploadReceipt>;
  pdf(options?: Contracts.PdfOptions): Promise<Contracts.PdfResult>;
  screenshot(): Promise<Uint8Array>;
  startRecording(options?: Contracts.ScreencastRecordingOptions): Promise<Contracts.RecordingManifest>;
  stopRecording(): Promise<Contracts.RecordingManifest>;
  exportRecording(destDir: string): Contracts.RecordingManifest;
  recordingManifest(): Contracts.RecordingManifest;
  recordingStatus(): Promise<Contracts.RecordingManifest>;
  exportRecordingVideo(
    destPath: string,
    options?: Contracts.RecordingVideoOptions,
  ): Promise<Contracts.RecordingVideoExport>;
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

function remoteHandoff(control: RemoteBrowserControl): SessionHandoff {
  const value = async <K extends Contracts.OpName>(op: K, args: Contracts.OpMap[K]["args"], key?: string) => {
    try {
      return (await control.callOp(op, args, key)).value;
    } catch (error) {
      // The same refusal a local session throws.
      if (error instanceof RemoteHttpError && error.reason === "action_refused:controller_busy")
        throw new ActionRefusalError("controller_busy", "Someone else holds control of this session");
      throw error;
    }
  };
  return {
    get state() {
      return control.meta.handoffState;
    },
    events: () => [...(control.meta.recentHandoffEvents ?? [])],
    detect: () => value("handoffDetect", {}),
    exportState: () => value("handoffExport", {}),
    importState: async (state) => {
      await value("handoffImport", { state }, randomUUID());
    },
    pause: (reason = "manual", options) =>
      value(
        "handoffPause",
        { reason, ...(options?.review === undefined ? {} : { review: options.review }) },
        randomUUID(),
      ),
    resume: (updatedState, options) =>
      value(
        "handoffResume",
        { ...(updatedState ? { updatedState } : {}), ...(options?.reviewed ? { reviewed: true } : {}) },
        randomUUID(),
      ),
    cancel: () => value("handoffCancel", {}, randomUUID()),
  };
}

/** Sends `act`/`run` with `throwOnRefusal` off on the wire, then applies it to the reply locally. */
async function remoteAction<K extends "act" | "run">(
  control: RemoteBrowserControl,
  op: K,
  payload: { step: Contracts.ActionStep } | { steps: readonly Contracts.ActionStep[] },
  options: (Contracts.ActOptions & Contracts.BatchRunOptions) | undefined,
  onReply?: (value: Contracts.OpReply<K>["value"]) => void,
): Promise<Contracts.OpReply<K>["value"]> {
  let wireOptions: object | undefined;
  if (options) {
    const { signal: _signal, ...rest } = options;
    wireOptions = { ...rest, throwOnRefusal: false };
  }
  const args = { ...payload, ...(wireOptions ? { options: wireOptions } : {}) } as Contracts.OpMap[K]["args"];
  const reply = await control.callOp(op, args, options?.idempotencyKey ?? randomUUID());
  onReply?.(reply.value);
  const value = reply.value as Contracts.ActReceipt | Contracts.BatchActionReceipt;
  if (value.snapshot) value.snapshot = attachSnapshotHelpers(value.snapshot);
  if (options?.throwOnRefusal && value.effect === "refused") {
    const reason = (value.evidence?.reason ?? "target_not_found") as Contracts.ActionRefusalReason;
    const detail =
      op === "act" ? (value as Contracts.ActReceipt).error : (value as Contracts.BatchActionReceipt).detail;
    throw new ActionRefusalError(
      reason,
      detail ?? `${op === "act" ? "Action" : "Batch"} refused (${reason})`,
    );
  }
  return reply.value;
}

/** Daemon recording calls; typed export refusals surface as the same `RecordingExportError` as local. */
async function remoteRecording(
  control: RemoteBrowserControl,
  subPath: string,
  method: "GET" | "POST",
  body?: object,
): Promise<Response> {
  try {
    return await control.recordingRequest(subPath, method, body);
  } catch (error) {
    const reason = error instanceof RemoteHttpError ? error.reason : undefined;
    const code = RECORDING_EXPORT_ERROR_CODES.find((c) => c === reason);
    if (!code) throw error;
    throw new RecordingExportError(code, "Remote recording export refused");
  }
}

function isVideoExport(value: unknown): value is Contracts.RecordingVideoExport {
  if (value === null || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.recordingId === "string" &&
    v.codec === "h264" &&
    ["startOffsetMs", "endOffsetMs", "durationMs", "frameCount"].every((k) => typeof v[k] === "number")
  );
}

/** The export's metadata header, or a loud `recording_export_invalid` (a stripped header is not `{}`). */
function exportMetadata(res: Response): Contracts.RecordingVideoExport {
  let meta: unknown;
  try {
    meta = JSON.parse(res.headers.get("x-belljar-recording") ?? "");
  } catch {
    meta = undefined;
  }
  const type = res.headers.get("content-type") ?? "";
  if (!type.startsWith("video/mp4") || !isVideoExport(meta)) {
    throw new RecordingExportError(
      "recording_export_invalid",
      `Export reply is not an MP4 with recording metadata (content-type ${type || "missing"})`,
    );
  }
  return meta;
}

/** Streams the body to a private `.partial` beside `destPath`, then renames it into place. */
async function saveVideo(res: Response, destPath: string): Promise<number> {
  mkdirSync(dirname(destPath), { recursive: true });
  const partial = `${destPath}.${randomUUID()}.partial`;
  const file = await open(partial, "wx", 0o600);
  let bytes = 0;
  try {
    const reader = res.body?.getReader();
    for (let chunk = await reader?.read(); chunk && !chunk.done; chunk = await reader?.read()) {
      await file.write(chunk.value);
      bytes += chunk.value.byteLength;
    }
    await file.close();
    renameSync(partial, destPath);
    return bytes;
  } catch (error) {
    await file
      .close()
      .catch((error: unknown) => debuglog("belljar")(`recording: partial close failed: ${String(error)}`));
    rmSync(partial, { force: true });
    throw error;
  }
}

async function exportRemoteVideo(
  control: RemoteBrowserControl,
  destPath: string,
  tabId: string | undefined,
): Promise<Contracts.RecordingVideoExport> {
  const res = await remoteRecording(
    control,
    `/export${tabId ? `?tab=${encodeURIComponent(tabId)}` : ""}`,
    "GET",
  );
  let meta: Contracts.RecordingVideoExport;
  try {
    meta = exportMetadata(res);
  } catch (error) {
    await res.body
      ?.cancel()
      .catch((e: unknown) => debuglog("belljar")(`recording: body cancel failed: ${String(e)}`));
    throw error;
  }
  return { ...meta, path: destPath, bytes: await saveVideo(res, destPath) };
}

const throws = (op: string) => (): never => {
  throw new UnsupportedRemoteOperationError(op);
};
const rejects = (op: string) => () => Promise.reject(new UnsupportedRemoteOperationError(op));

export function createRemoteCatalogTransport(control: RemoteBrowserControl): CatalogTransport {
  return {
    transportKind: "remote",
    async invoke<K extends CatalogOpName>(
      op: K,
      args: CatalogInputMap[K],
      options?: { clientVersion?: string },
    ): Promise<CatalogOutputMap[K]> {
      const reply = await control.callOp(
        op,
        args,
        op === "snapshot" ? randomUUID() : undefined,
        options?.clientVersion ?? CATALOG_VERSION,
      );
      return reply.value as CatalogOutputMap[K];
    },
  };
}

export function createRemoteSessionOps(control: RemoteBrowserControl): SessionOpsFacade {
  const catalog = new CatalogClient(createRemoteCatalogTransport(control));
  const handoff = remoteHandoff(control);
  let lastApiExchanges: Contracts.CapturedApiExchange[] = [];
  // The daemon spends a one-shot accept when an act/run reaches it; this mirrors which one is still unspent.
  let remoteOneShotGen = 0;
  let armedRemoteOneShot: number | null = null;

  const ops: SessionOpsFacade = {
    isRemote: true,
    downloadDirectory: null,
    recordingDirectory: null,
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
      const result = await catalog.snapshot(toWireSnapshotOptions(options));
      return attachSnapshotHelpers(result);
    },
    watchPoll(options = {}) {
      return catalog.watch(options);
    },
    async dialogs() {
      return (await control.callOp("dialogs", {})).value;
    },
    async setDialogPolicy(policy) {
      // Handlers run caller-side code per dialog; only fixed decisions cross the wire.
      if (typeof policy === "function") throw new UnsupportedRemoteOperationError("setDialogPolicy(handler)");
      const gen = ++remoteOneShotGen;
      await control.callOp("setDialogPolicy", { policy }, randomUUID());
      if (gen === remoteOneShotGen) {
        armedRemoteOneShot = typeof policy === "object" && policy.accept && policy.once === true ? gen : null;
      }
    },
    armedOneShotDialogGen: () => armedRemoteOneShot,
    async expireOneShotDialog(gen) {
      if (armedRemoteOneShot !== gen) return;
      armedRemoteOneShot = null;
      await control.callOp("setDialogPolicy", { policy: "dismiss" }, randomUUID());
    },
    cookieHeader: rejects("cookieHeader"),
    watch(options) {
      return streamWatchCatalog((args) => catalog.watch(args), options);
    },
    startTraceRecording: (options) => startRemoteTraceRecording(control, options),
    listTraces: () => listRemoteLeaseTraces(control),
    downloadTrace: (traceId, destPath, options) =>
      downloadRemoteLeaseTrace(control, traceId, destPath, options),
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
    act: (step, options) => {
      armedRemoteOneShot = null;
      return remoteAction(control, "act", { step }, options);
    },
    run: (steps, options) => {
      armedRemoteOneShot = null;
      return remoteAction(control, "run", { steps }, options, (value) => {
        lastApiExchanges = value.apiExchanges ?? [];
      });
    },
    // Run script strictly in the caller's own trust domain (never inside the shared daemon).
    script: (code, options) => executeSandboxedScript(ops, code, options),
    receipts: () => control.networkReceipts(),
    egressMeteringStats: () => control.getEgressMeteringStats(),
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
      return { ...reply.value, toWebMcpTools: () => toWebMcpTools(reply.value) };
    },
    detectHandoff: () => handoff.detect(),
    handoff: () => handoff,
    // The daemon captures every owner action's downloads itself; there is no local directory to report.
    enableDownloads: async () => null,
    waitForDownload: rejects("waitForDownload"),
    downloads: () => [],
    listDownloads: () => listRemoteDownloads(control),
    downloadFile: (filename, destPath) => downloadRemoteFile(control, filename, destPath),
    uploadFile: (filename, source) => uploadRemoteFile(control, filename, source),
    pdf: async (options = {}) => (await control.callOp("controlPdf", options)).value,
    screenshot: () => control.screenshot(),
    startRecording: async (options = {}) =>
      (await remoteRecording(control, "/start", "POST", options)).json(),
    stopRecording: async () => (await remoteRecording(control, "/stop", "POST", {})).json(),
    recordingStatus: async () => (await remoteRecording(control, "", "GET")).json(),
    exportRecordingVideo: (destPath, options = {}) => exportRemoteVideo(control, destPath, options.tabId),
    exportRecording: throws("exportRecording"),
    recordingManifest: throws("recordingManifest"),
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
    captureProfileData: rejects("captureProfileData"),
    restoreProfileData: rejects("restoreProfileData"),
    recordHumanInteraction: () => control.meta.humanInteractionSeq,
    close: () => control.close(),
  };
  return ops;
}
