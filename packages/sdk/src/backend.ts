// SPDX-License-Identifier: Apache-2.0
// What a session can do, whether its browser runs in this process or on a daemon.
import type * as Contracts from "@belljar/contracts";
import type { HandoffController, RuntimeSession } from "@belljar/runtime";
import type { SessionSpec } from "./open-options.ts";
import type { DownloadedLeaseTrace, DownloadTraceOptions } from "./remote-files.ts";

export interface OpenCdpEndpointOptions {
  /** An observer sees what the owner does and changes nothing. */
  role?: Contracts.ControlRole;
  ttlMs?: number;
  /**
   * `playwright` lets an unmodified Playwright or Puppeteer client drive the browser: it sends
   * `Runtime.enable`, which pages can notice. `quiet` (default) does not let it. Owner only.
   */
  compatibility?: Contracts.CdpCompatibilityMode;
}

export interface CdpBridgeEndpoint {
  readonly role: Contracts.ControlRole;
  readonly compatibility: Contracts.CdpCompatibilityMode;
  readonly httpUrl: string;
  readonly wsUrl: string;
  /** `wsUrl` again. Pass it with `headers` to `chromium.connectOverCDP(wsEndpoint, { headers })`. */
  readonly wsEndpoint: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly token: string;
  readonly expiresAtMs: number;
  readonly isClosed: boolean;
  /** Ends it. Control is back then, whatever the driver did: look at the page before you act. */
  close(): Promise<void>;
}
/** How the session itself ends one: control comes back only when it is asked for. */
export type LentCdpEndpoint = Omit<CdpBridgeEndpoint, "close"> & {
  close(how?: { readonly takeBack?: boolean }): Promise<void>;
};

export interface OpenLiveViewOptions {
  /** `watch` (default) shows the page. `interactive` also passes on clicks, scrolling and keys. */
  mode?: Contracts.LiveViewMode;
  /**
   * How long the link works. An `interactive` one gets 5 minutes unless this says otherwise and keeps the session alive
   * for as long, up to 24 hours from when that opened. A longer one is refused.
   */
  ttlMs?: number;
  /** The most pictures a second a viewer gets. */
  fps?: number;
}

export interface LiveViewEndpoint {
  readonly mode: Contracts.LiveViewMode;
  /** The page, to open or to embed. Its token is in the fragment, which browsers do not send. */
  readonly url: string;
  readonly streamUrl: string;
  readonly frameUrl: string;
  readonly inputUrl: string;
  readonly token: string;
  readonly expiresAtMs: number;
  readonly isClosed: boolean;
  close(): Promise<void>;
}

export interface SaveProfileOptions {
  /**
   * Whose cookies and storage to keep. Default: every site the session names in `allow` and, with `"*"`, the site it
   * is on.
   */
  readonly allowedOrigins?: readonly string[];
  /** Refuses with a version conflict when somebody saved it since this version. */
  readonly expectedVersion?: number;
}

export interface SessionSecrets {
  register(
    name: string,
    value: string,
    options: Contracts.RegisterSecretOptions,
  ): Promise<Contracts.SecretHandle>;
  list(): Promise<Contracts.SecretHandle[]>;
  delete(name: string): Promise<boolean>;
}

export type SessionHandoff = Pick<
  HandoffController,
  "state" | "events" | "detect" | "exportState" | "importState" | "pause" | "resume" | "cancel"
> &
  Partial<Pick<HandoffController, "words">>;

export interface SessionBackend
  extends Pick<
    RuntimeSession,
    | "act"
    | "apiExchanges"
    | "closeTab"
    | "cookieHeader"
    | "detectHandoff"
    | "downloadFile"
    | "exportApiSpec"
    | "exportRecording"
    | "exportRecordingVideo"
    | "goto"
    | "humanInteractionSeq"
    | "issueSignedReceipt"
    | "latestSnapshotId"
    | "listDownloads"
    | "openTab"
    | "pdf"
    | "receipts"
    | "run"
    | "screenshot"
    | "setDialogPolicy"
    | "snapshot"
    | "startRecording"
    | "startTraceRecording"
    | "stopRecording"
    | "switchTab"
    | "tabs"
    | "uploadFile"
    | "waitForDownload"
    | "watch"
    | "watchPoll"
  > {
  readonly isRemote: boolean;
  /** Why a local session is over, once it is. A server says so in its answers. */
  readonly endedBy?: Contracts.RetirementReason;
  /** Counts as use of a local session. A server counts for itself. */
  touch?(): void;
  /** Asks without using it. */
  isOver(): Promise<boolean>;
  /** As the server that has it says. */
  readonly egressPolicy?: Contracts.EgressPolicy;
  readonly profile?: Contracts.OpenedProfile;
  readonly lease: Contracts.ReadyLease;
  readonly readiness: Contracts.ReadinessReceipt;
  readonly persona?: Contracts.ResolvedPersona;
  readonly humanize?: boolean | Contracts.HumanizeOptions;
  readonly renderProfile?: Contracts.RenderProfile;
  readonly capability: Contracts.ControlCapability;
  saveProfile(profileId: string, options: SaveProfileOptions): Promise<Contracts.EncryptedProfileMetadata>;
  /** Undefined when nothing here would catch a secret on its way out. */
  readonly secrets?: SessionSecrets;
  /** What a copy has to be opened with to guard what this session guards. */
  guards(): Promise<Pick<SessionSpec, "secrets" | "secretsOf">>;
  dialogs(): Contracts.JavaScriptDialogEvent[] | Promise<Contracts.JavaScriptDialogEvent[]>;
  /** Forgets an "accept the next dialog" that the next action did not use up. */
  dropOneShotDialog(): Promise<void>;
  handoff(): SessionHandoff;
  egressMeteringStats(): Contracts.EgressMeteringStats | null;
  listTraces(): Promise<Contracts.ListLeaseTracesReply>;
  downloadTrace(
    traceId: string,
    destPath?: string,
    options?: DownloadTraceOptions,
  ): Promise<DownloadedLeaseTrace>;
  recordingStatus(): Promise<Contracts.RecordingManifest>;
  rotateProxy(request: Contracts.RotateProxyRequest): Promise<Contracts.RotateProxyReply>;
  /** Shows every request the policy allows to `handler`. Refused where the browser is not in this process. */
  setRequestHook(handler: Contracts.RequestHookHandler | null): Promise<void>;
  openCdpEndpoint(options: OpenCdpEndpointOptions): Promise<CdpBridgeEndpoint>;
  /** `onReturn` hears of the person giving control back, on local sessions. */
  openLiveView(options: OpenLiveViewOptions & { onReturn?: () => void }): Promise<LiveViewEndpoint>;
  end(reason: Contracts.RetirementReason): Promise<Contracts.RetirementReceipt>;
}
