// SPDX-License-Identifier: Apache-2.0
// A session whose browser runs on a daemon.
import { randomUUID } from "node:crypto";
import { debuglog } from "node:util";
import type * as Contracts from "@belljar/contracts";
import {
  ActionRefusalError,
  ActionUnknownAfterDispatchError,
  ATTEMPT_HEADER,
  attachSnapshotHelpers,
  BelljarError,
  clockSays,
  createEmptyResourceByteMap,
  EgressRefusedError,
  HTTP_V1_ROUTES,
  ignored,
  isPlainObject,
  isUnsent,
  LeaseExpiredError,
  messageOf,
  streamWatch,
} from "@belljar/contracts";
import type * as Runtime from "@belljar/runtime";
import { signedTrace, signPreparedReceiptEvidence } from "@belljar/runtime";
import type * as Backend from "./backend.ts";
import { ServerUnreachableError, SessionsLeftOpenError } from "./errors.ts";
import type { HeldSession } from "./held-session.ts";
import { type DownloadTraceOptions, RemoteFiles } from "./remote-files.ts";
import {
  RemoteHttpError,
  type RemoteRequest,
  type RemoteServer,
  UnsupportedRemoteOperationError,
} from "./remote-http.ts";

/** As many as a daemon keeps. */
const MAX_KEPT = 2_000;
/** A connection that dies may get a request sent twice. These must not happen twice. */
const ONCE: ReadonlySet<Contracts.OpName> = new Set([
  "goto",
  "snapshot",
  "act",
  "run",
  "tabOpen",
  "tabSwitch",
  "tabClose",
  "waitForDownload",
  "setDialogPolicy",
  "handoffPause",
  "handoffResume",
  "handoffCancel",
  "handoffImport",
]);

/** How long a caller who gave up waits to hear whether it had begun. */
const CALL_OFF_MS = 2_000;

/** What a local session says of one that was cancelled before it began. */
const CANCELLED: Partial<Record<Contracts.OpName, string>> = {
  goto: "navigation_aborted",
  snapshot: "snapshot_aborted",
};

const log = ignored("remote session");

const refused = (operation: string) => async (): Promise<never> => {
  throw new UnsupportedRemoteOperationError(operation);
};

/** Without what cannot be sent. */
function wireOptions<T extends { signal?: AbortSignal }>({ signal: _, ...rest }: T = {} as T) {
  return Object.keys(rest).length ? rest : undefined;
}

type Issue = Extract<Contracts.ControlRequest, { op: "issue" }>;
type LiveScope = { scope: "live_view" };

export interface RemoteSessionState {
  readonly handle: string;
  readonly ready: NonNullable<Contracts.LeaseStatus["ready"]>;
  readonly status: Contracts.LeaseStatus;
  readonly attached: Contracts.ControlAttachReply;
  readonly held: HeldSession;
  /** The caller's own, when the daemon did not choose one. */
  readonly renderProfile?: Contracts.RenderProfile;
}

export class RemoteSession implements Backend.SessionBackend {
  readonly isRemote = true;
  readonly handle: string;
  readonly lease: Contracts.ReadyLease;
  readonly readiness: Contracts.ReadinessReceipt;
  readonly persona?: Contracts.ResolvedPersona;
  readonly humanize?: boolean | Contracts.HumanizeOptions;
  readonly renderProfile?: Contracts.RenderProfile;
  readonly egressPolicy?: Contracts.EgressPolicy;
  readonly profile?: Contracts.OpenedProfile;
  readonly capability: Contracts.ControlCapability;
  readonly secrets?: Backend.SessionSecrets;
  readonly #files: RemoteFiles;
  readonly #access: Required<Pick<RemoteRequest, "token" | "lease">>;
  #meta: Contracts.SessionMetaDelta;
  #evidence: Contracts.SessionEvidence = {
    next: { actions: 0, network: 0, exchanges: 0 },
    actions: [],
    network: [],
    exchanges: [],
    bytesByResourceType: createEmptyResourceByteMap(),
    terminalOutcome: "ok",
  };
  /** A trace recording being started: what runs before it is on would be missing from it. */
  #starting?: Promise<unknown>;
  #hasOneShotDialog = false;
  readonly #held: HeldSession;

  constructor(
    private readonly server: RemoteServer,
    { handle, ready, status, attached, held, renderProfile }: RemoteSessionState,
  ) {
    const { grant, meta, secretsSupported } = attached;
    this.handle = handle;
    this.#held = held;
    this.lease = ready.lease;
    this.readiness = ready.receipt;
    this.persona = ready.persona;
    this.humanize = ready.humanize;
    this.renderProfile = ready.persona?.renderProfile ?? renderProfile;
    this.egressPolicy = status.egress;
    this.profile = status.profile;
    this.capability = grant.capability;
    this.#meta = meta;
    this.#access = {
      token: grant.token,
      lease: { leaseId: ready.lease.leaseId, generation: grant.generation },
    };
    this.#files = new RemoteFiles(server, handle, this.#access);
    if (secretsSupported) this.secrets = this.#secrets();
  }

  #send(rest: string, request?: RemoteRequest): Promise<Response> {
    return this.server.send(`${HTTP_V1_ROUTES.lease(this.handle)}${rest}`, { ...this.#access, ...request });
  }
  async #json<T>(rest: string, request?: RemoteRequest): Promise<T> {
    return (await (await this.#send(rest, request)).json()) as T;
  }

  /** Has the server leave a request undone that nobody got an answer to. False when it had begun, or may have. */
  async #callOff(attempt: string): Promise<boolean> {
    const path = `/ops/${attempt}`;
    const signal = AbortSignal.timeout(CALL_OFF_MS);
    const said = await this.#json<Contracts.CallOffReply>(path, { method: "DELETE", signal }).catch(log);
    return said?.begun === false;
  }

  async #call<K extends Contracts.OpName>(
    op: K,
    args: Contracts.OpMap[K]["args"],
    {
      signal,
      idempotencyKey = ONCE.has(op) ? randomUUID() : undefined,
    }: { signal?: AbortSignal; idempotencyKey?: string } = {},
  ): Promise<Contracts.OpMap[K]["result"]> {
    const starting = this.#starting;
    try {
      await starting;
    } finally {
      if (this.#starting === starting) this.#starting = undefined;
    }
    const assertWanted = () => {
      if (signal?.aborted)
        throw Object.assign(new Error(CANCELLED[op] ?? "action_aborted"), { code: "aborted" });
    };
    assertWanted();
    if (op === "act" || op === "run") this.#hasOneShotDialog = false;
    const attempt = randomUUID();
    const request = this.#json<Contracts.OpReply<K>>("/ops", {
      method: "POST",
      headers: { [ATTEMPT_HEADER]: attempt, ...(idempotencyKey && { "idempotency-key": idempotencyKey }) },
      json: { op, args, since: this.#evidence.next },
      signal,
    });
    const { value, meta, evidence } = await request.catch(async (error: unknown) => {
      const isAnswer =
        error instanceof BelljarError && (error as RemoteHttpError).code !== "owner_unreachable";
      const hasEnded = this.#held.isLostWith(error);
      if (isUnsent(error)) throw new ServerUnreachableError(this.server.origin, error, { hasEnded });
      if (isAnswer) throw error;
      // It was sent, so it may have happened, also when the caller no longer wants it.
      if (idempotencyKey && op !== "snapshot" && !(await this.#callOff(attempt)))
        throw new ActionUnknownAfterDispatchError(op, idempotencyKey, messageOf(error));
      assertWanted();
      throw error;
    });
    if (meta.seq >= this.#meta.seq) this.#meta = meta;
    if (evidence) this.#learn(evidence);
    return value;
  }

  /** Adds what is new. Two operations at once are answered in either order and may tell the same. */
  #learn(told: Contracts.SessionEvidence): void {
    const known = this.#evidence;
    const merged = <K extends "actions" | "network" | "exchanges">(list: K) => {
      const isKnown = known.next[list] - (told.next[list] - told[list].length);
      return [...known[list], ...told[list].slice(Math.max(0, isKnown))].slice(-MAX_KEPT);
    };
    const isNewer = told.next.actions >= known.next.actions && told.next.network >= known.next.network;
    this.#evidence = {
      ...(isNewer ? told : known),
      next: {
        actions: Math.max(known.next.actions, told.next.actions),
        network: Math.max(known.next.network, told.next.network),
        exchanges: Math.max(known.next.exchanges, told.next.exchanges),
      },
      actions: merged("actions") as Contracts.ActionReceipt[],
      network: merged("network") as Contracts.NetworkReceipt[],
      exchanges: merged("exchanges") as Contracts.CapturedApiExchange[],
    };
  }

  async guards() {
    const held = (await this.secrets?.list()) ?? [];
    return { secretsOf: held.length ? this.handle : undefined };
  }

  // The page

  goto = (url: string, options?: Contracts.NavigateOptions): Promise<Contracts.NavigateResult> =>
    this.#call("goto", { url, options: wireOptions(options) }, { signal: options?.signal });
  async snapshot(
    options: Contracts.SnapshotOptions & Contracts.SnapshotCatalogInput = {},
  ): Promise<Contracts.PageSnapshot> {
    const page = await this.#call("snapshot", wireOptions(options) ?? {}, { signal: options.signal });
    return this.#hasBase(page)
      ? attachSnapshotHelpers(page)
      : this.snapshot({ ...options, diff: false, resetDiff: undefined });
  }
  /** The pages this program was given. Another one with the same session may have been given others. */
  readonly #given = new Set<number>();
  #hasBase({ snapshotId, diffMode, tree }: Contracts.SnapshotCatalogResult): boolean {
    const [, base] = /^# diff snap=\d+ base=(\d+)/.exec(diffMode === "diff" ? tree : "") ?? [];
    const isGiven = base === undefined || this.#given.has(Number(base));
    if (isGiven) this.#given.add(snapshotId);
    return isGiven;
  }
  /** The action is done, so its receipt comes back whatever becomes of the page. */
  async #withPage<R extends Contracts.ActReceipt | Contracts.BatchActionReceipt>(
    receipt: R,
    options?: Contracts.SnapshotOptions,
  ): Promise<R> {
    const { snapshot } = receipt;
    if (snapshot)
      receipt.snapshot = this.#hasBase(snapshot)
        ? attachSnapshotHelpers(snapshot)
        : await this.snapshot({ ...options, diff: false }).catch(ignored("remote: page after an action"));
    return receipt;
  }
  watchPoll = (options: Contracts.WatchCatalogInput = {}): Promise<Contracts.WatchCatalogResult> =>
    this.#call("watch", options);
  watch = (options?: Contracts.WatchOptions): AsyncGenerator<Contracts.WatchEvent, void, void> =>
    streamWatch(this.watchPoll, options);
  async act(step: Contracts.ActionStep, options?: Contracts.ActOptions): Promise<Contracts.ActReceipt> {
    return this.#withPage(
      await this.#call("act", { step, options: wireOptions(options) }, options),
      options?.returnSnapshotOptions,
    );
  }
  async run(
    steps: readonly Contracts.ActionStep[],
    options?: Contracts.BatchRunOptions,
  ): Promise<Contracts.BatchActionReceipt> {
    return this.#withPage(
      await this.#call("run", { steps, options: wireOptions(options) }, options),
      options?.returnSnapshotOptions,
    );
  }
  async screenshot(): Promise<Uint8Array> {
    return new Uint8Array(Buffer.from((await this.#call("controlScreenshot", {})).base64, "base64"));
  }
  pdf = (options: Contracts.PdfOptions = {}): Promise<Contracts.PdfResult> =>
    this.#call("controlPdf", options);

  dialogs = (): Promise<Contracts.JavaScriptDialogEvent[]> => this.#call("dialogs", {});
  async setDialogPolicy(
    policy: Contracts.JavaScriptDialogPolicy | Contracts.JavaScriptDialogDecision,
  ): Promise<void> {
    if (typeof policy === "function") throw new UnsupportedRemoteOperationError("setDialogPolicy(handler)");
    await this.#call("setDialogPolicy", { policy });
    this.#hasOneShotDialog = isPlainObject(policy) && policy.accept === true && policy.once === true;
  }
  async dropOneShotDialog(): Promise<void> {
    if (this.#hasOneShotDialog) await this.setDialogPolicy("dismiss");
  }

  tabs = (): Promise<Contracts.TabInfo[]> => this.#call("tabList", {});
  async openTab(url?: string): Promise<Contracts.TabInfo> {
    try {
      return await this.#call("tabOpen", { url });
    } catch (error) {
      if (!url || !(error instanceof RemoteHttpError)) throw error;
      const { code, reason = "" } = error;
      const [, unknown] = /\((dns_\w+)\)/.exec(reason) ?? [];
      if (unknown) throw new ActionRefusalError(unknown, reason);
      if (code !== "egress_refused") throw error;
      throw new EgressRefusedError(url, reason || "origin_not_allowed");
    }
  }
  switchTab = (targetId: string): Promise<Contracts.TabInfo> => this.#call("tabSwitch", { targetId });
  async closeTab(targetId: string): Promise<void> {
    await this.#call("tabClose", { targetId });
  }

  // What happened

  receipts = (): Contracts.NetworkReceipt[] => [...this.#evidence.network];
  apiExchanges = (): Contracts.CapturedApiExchange[] => [...this.#evidence.exchanges];
  egressMeteringStats = (): Contracts.EgressMeteringStats | null => {
    const { egressMeteringStats } = this.#evidence;
    return egressMeteringStats ? structuredClone(egressMeteringStats) : null;
  };
  async exportApiSpec(): Promise<Contracts.ExportedApiSpec> {
    return this.#call("exportApiSpec", {});
  }
  /** Signed here: neither the key nor the caller's records are sent. */
  async issueSignedReceipt({
    includeRecording,
    settleTimeoutMs,
    ...signing
  }: Runtime.IssueReceiptOptions): Promise<Contracts.SignedEvidenceReceipt> {
    const evidence = await this.#call("prepareReceipt", { includeRecording, settleTimeoutMs });
    return signPreparedReceiptEvidence(evidence, signing);
  }

  get latestSnapshotId(): number {
    return this.#meta.latestSnapshotId;
  }

  // People

  get humanInteractionSeq(): number {
    return this.#meta.humanInteractionSeq;
  }
  detectHandoff = (): Promise<Contracts.HandoffDetection> => this.#call("handoffDetect", {});
  handoff(): Backend.SessionHandoff {
    const state = () => this.#meta.handoffState;
    return {
      get state() {
        return state();
      },
      events: () => [...(this.#meta.recentHandoffEvents ?? [])],
      detect: this.detectHandoff,
      exportState: () => this.#call("handoffExport", {}),
      importState: async (state) => {
        await this.#call("handoffImport", { state });
      },
      pause: (reason = "manual", { review } = {}) => this.#call("handoffPause", { reason, review }),
      resume: (updatedState, { reviewed } = {}) => this.#call("handoffResume", { updatedState, reviewed }),
      cancel: () => this.#call("handoffCancel", {}),
    };
  }

  /** A token for something that lasts, and how to take it back. */
  async #issue<R extends Issue>(request: R) {
    const { grant, endpoint } = await this.#json<Contracts.ControlIssueReply>("/control", {
      method: "POST",
      headers: { "idempotency-key": randomUUID() },
      json: request,
    });
    let isClosed = false;
    return {
      grant,
      endpoint: endpoint as R extends LiveScope
        ? Extract<Contracts.ControlEndpoint, LiveScope>
        : Exclude<Contracts.ControlEndpoint, LiveScope>,
      isClosed: () => isClosed,
      close: async ({ takeBack }: { readonly takeBack?: boolean } = {}) => {
        const json: Contracts.ControlRequest = { op: "revoke", grantId: grant.grantId, takeBack };
        if (!isClosed) await this.#send("/control", { method: "POST", json });
        isClosed = true;
      },
    };
  }

  async openCdpEndpoint({
    role = "owner",
    ttlMs,
    compatibility = "quiet",
  }: Backend.OpenCdpEndpointOptions): Promise<Backend.LentCdpEndpoint> {
    const { grant, endpoint, isClosed, close } = await this.#issue(
      role === "owner"
        ? { op: "issue", scope: "cdp_owner", ttlMs, compatibility }
        : { op: "issue", scope: "cdp_observer", ttlMs },
    );
    const wsUrl = `${this.server.origin.replace(/^http/, "ws")}${endpoint.wsPath}`;
    return {
      role,
      compatibility,
      httpUrl: `${this.server.origin}${endpoint.discoveryPath}`,
      wsUrl,
      wsEndpoint: wsUrl,
      headers: { Authorization: `Bearer ${grant.token}` },
      token: grant.token,
      expiresAtMs: grant.expiresAtMs,
      get isClosed() {
        return isClosed();
      },
      close,
    };
  }

  async openLiveView({
    mode = "watch",
    ttlMs,
    fps,
  }: Backend.OpenLiveViewOptions): Promise<Backend.LiveViewEndpoint> {
    const { grant, endpoint, isClosed, close } = await this.#issue({
      op: "issue",
      scope: "live_view",
      mode,
      ttlMs,
      fps,
    });
    // A review keeps the session alive.
    this.lease.deadlineMs = Math.max(this.lease.deadlineMs, grant.expiresAtMs);
    const { origin } = new URL(endpoint.url);
    return {
      mode,
      url: `${endpoint.url}#token=${encodeURIComponent(grant.token)}`,
      streamUrl: `${origin}${endpoint.streamPath}`,
      frameUrl: `${origin}${endpoint.framePath}`,
      inputUrl: `${origin}${endpoint.inputPath}`,
      token: grant.token,
      expiresAtMs: grant.expiresAtMs,
      get isClosed() {
        return isClosed();
      },
      close,
    };
  }

  // Files

  waitForDownload = (timeoutMs?: number): Promise<Contracts.LeaseDownloadEntry> =>
    this.#call("waitForDownload", { timeoutMs });
  listDownloads = (): Promise<Contracts.LeaseDownloadEntry[]> => this.#files.downloads();
  downloadFile = (
    filename: string,
    destPath?: string,
    options?: Contracts.SaveOptions,
  ): Promise<Contracts.DownloadedFile> => this.#files.download(filename, destPath, options);
  uploadFile = (filename: string, source: Uint8Array | string): Promise<Contracts.LeaseUploadReceipt> =>
    this.#files.upload(filename, source);

  // Recordings

  listTraces = (): Promise<Contracts.ListLeaseTracesReply> => this.#files.traces();
  downloadTrace = (traceId: string, destPath?: string, options?: DownloadTraceOptions) =>
    this.#files.trace(traceId, destPath, options);

  /** The daemon records and signs. */
  startTraceRecording(options: Runtime.SessionTraceOptions = {}): Runtime.SessionTraceHandle {
    let started = { traceId: options.traceId ?? "", startedAtMs: Date.now() };
    const starting = this.#json<Contracts.StartLeaseTraceReply>("/traces/start", {
      method: "POST",
      json: options,
    });
    const ready = starting.then((reply) => {
      started = reply;
    });
    // Whoever waits for it is told: the next operation, `ready` and `stop`.
    ready.catch((error: unknown) => debuglog("belljar")("trace: %s", String(error)));
    this.#starting = ready;
    return {
      get traceId() {
        return started.traceId;
      },
      get startedAtMs() {
        return started.startedAtMs;
      },
      ready,
      stop: async (privateKeyPem) => {
        if (privateKeyPem)
          throw new Error("The daemon signs remote recordings: do not send it a private key");
        await ready;
        const summary = await this.#json<Contracts.StopLeaseTraceReply>("/traces/stop", { method: "POST" });
        const { traceId, publicKeyPem } = summary;
        const { ndjson } = await this.#files.trace(traceId, undefined, { publicKeyPem });
        return signedTrace(ndjson, summary);
      },
    };
  }

  #recording = (action: "" | "/start" | "/stop", options?: object): Promise<Contracts.RecordingManifest> =>
    this.#json(`/live/recording${action}`, action ? { method: "POST", json: options ?? {} } : {});
  startRecording = (options?: Contracts.ScreencastRecordingOptions) => this.#recording("/start", options);
  stopRecording = () => this.#recording("/stop");
  recordingStatus = () => this.#recording("");
  exportRecordingVideo = (
    destPath: string,
    options?: Contracts.RecordingVideoOptions,
  ): Promise<Contracts.RecordingVideoExport> => this.#files.recordingVideo(destPath, options);

  // The rest

  #secrets(): Backend.SessionSecrets {
    return {
      register: (name, value, scope) =>
        this.#json("/secrets", { method: "POST", json: { ...scope, name, value } }),
      list: async () => [...(await this.#json<Contracts.ListLeaseSecretsReply>("/secrets")).secrets],
      delete: async (name) => {
        const path = `/secrets/${encodeURIComponent(name)}`;
        return (await this.#json<Contracts.DeleteLeaseSecretReply>(path, { method: "DELETE" })).deleted;
      },
    };
  }
  rotateProxy = (request: Contracts.RotateProxyRequest): Promise<Contracts.RotateProxyReply> =>
    this.#json("/proxy", { method: "POST", json: request });
  setRequestHook = refused("setRequestHook");
  cookieHeader = refused("cookieHeader");
  saveProfile = (
    profileId: string,
    options: Backend.SaveProfileOptions,
  ): Promise<Contracts.EncryptedProfileMetadata> =>
    this.#json("/profile/save", { method: "POST", json: { profileId, ...options } });
  exportRecording(): never {
    throw new UnsupportedRemoteOperationError("exportRecording");
  }

  async isOver(): Promise<boolean> {
    try {
      const { state } = await this.#json<Contracts.LeaseStatus>("");
      return state === "revoked" || state === "reaped";
    } catch (error) {
      // Only a server that says so has ended it: one that cannot be reached, or does not know it, may be the wrong one.
      return error instanceof LeaseExpiredError;
    }
  }

  async end(reason: Contracts.RetirementReason): Promise<Contracts.RetirementReceipt> {
    try {
      return await this.#held.close(clockSays(reason) ? "client_ended" : reason);
    } catch (error) {
      if (error instanceof BelljarError) throw error;
      throw new SessionsLeftOpenError([this.lease.leaseId], [error], this.server.origin);
    }
  }
}
