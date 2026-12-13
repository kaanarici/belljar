// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type http from "node:http";
import { debuglog } from "node:util";
import type * as Contracts from "@belljar/contracts";
import { generateScopedTokenSecret, hashScopedToken, safeTokenHashEqual } from "@belljar/contracts";
import { redactUrl } from "@belljar/engine";
import { getGuardedControlBridge, type SharedScreencast } from "@belljar/engine/internal";

export const HANDOFF_UI_TEMPLATE = readFileSync(new URL("./handoff-ui.html", import.meta.url), "utf8");
export const handoffUiCsp = (nonce: string) =>
  `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'`;

const DEFAULT_HANDOFF_TTL_MS = 5 * 60_000;

export interface HandoffAuditEvent {
  type:
    | "http_rejected"
    | "ui_served"
    | "stream_connected"
    | "snapshot_captured"
    | "input_dispatched"
    | "resumed"
    | "cancelled"
    | "expired";
  handoffId: string;
  leaseId: string;
  generation: number;
  path?: string;
  reason?: string;
  inputType?: Contracts.HandoffInputEvent["type"];
  atMs: number;
}

export interface HandoffResumeContext {
  saveProfile: boolean;
  humanInteractionSeq: number;
}

export interface HandoffResumeResult {
  profileSaved?: boolean;
  profileMetadata?: Contracts.EncryptedProfileMetadata;
}

export interface HandoffServerOptions {
  control: Contracts.BrowserControl;
  leaseId: string;
  generation: number;
  reason?: Contracts.HandoffReason;
  ttlMs?: number;
  profileSaveAvailable?: boolean;
  /** @deprecated Ignored: the control's single shared screencast owns stream settings. */
  quality?: number;
  /** Viewport fallback until the shared screencast reports one. */
  maxWidth?: number;
  maxHeight?: number;
  /** @deprecated Ignored: the control's single shared screencast owns stream settings. */
  everyNthFrame?: number;
  onResume?: (
    ctx: HandoffResumeContext,
  ) => Promise<HandoffResumeResult | undefined> | HandoffResumeResult | undefined;
  onCancel?: (ctx: { humanInteractionSeq: number }) => Promise<void> | void;
  onExpire?: () => Promise<void> | void;
  onHumanInput?: (seq: number, event: Contracts.HandoffInputEvent) => void;
  onAudit?: (event: HandoffAuditEvent) => void;
}

export interface HandoffServer {
  readonly handoffId: string;
  readonly leaseId: string;
  readonly generation: number;
  readonly reason: Contracts.HandoffReason;
  readonly port: number;
  readonly url: string;
  readonly statusUrl: string;
  readonly streamUrl: string;
  readonly frameUrl: string;
  readonly snapshotUrl: string;
  readonly inputUrl: string;
  readonly resumeUrl: string;
  readonly cancelUrl: string;
  readonly token: string;
  readonly tokenHash: string;
  readonly expiresAtMs: number;
  readonly status: Contracts.HandoffEndpointStatus;
  readonly isClosed: boolean;
  readonly activeViewers: number;
  readonly humanInteractionSeq: number;
  waitForResolution(): Promise<Contracts.HandoffResolution>;
  close(): Promise<void>;
}

export type ProfileOutcome = Pick<Contracts.HandoffResolution, "profileSaved" | "profileMetadata">;
export type ViewerHandle = Awaited<ReturnType<SharedScreencast["addSink"]>>;

const OK = { ok: true } as const;

export function prepareHandoff(options: HandoffServerOptions) {
  if (options.ttlMs !== undefined && (!Number.isFinite(options.ttlMs) || options.ttlMs <= 0)) {
    throw new RangeError("createHandoffServer ttlMs must be a positive finite number");
  }

  const handle = getGuardedControlBridge(options.control);
  if (!handle) {
    throw new Error("BrowserControl does not provide a guarded CDP bridge handle");
  }
  if (options.control.leaseId !== options.leaseId) {
    throw new Error(
      `Handoff leaseId "${options.leaseId}" does not match control leaseId "${options.control.leaseId}"`,
    );
  }
  if (options.control.generation !== options.generation) {
    throw new Error(
      `Handoff generation ${options.generation} does not match control generation ${options.control.generation}`,
    );
  }

  handle.assertControlMutation("handoff");

  const now = Date.now();
  const expiresAtMs = Math.min(handle.deadlineMs, now + (options.ttlMs ?? DEFAULT_HANDOFF_TTL_MS));
  if (expiresAtMs <= now) {
    throw new Error(`Lease ${options.leaseId} deadline has already elapsed`);
  }

  const handoffId = `ho_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
  const leaseId = options.leaseId;
  const reason: Contracts.HandoffReason = options.reason ?? "manual";
  const { token, tokenHash } = generateScopedTokenSecret("handoff");
  const maxWidth = options.maxWidth ?? 1280;
  const maxHeight = options.maxHeight ?? 720;
  const profileSaveAvailable = Boolean(options.profileSaveAvailable);
  // sessionId follows the active tab, so read it fresh for every call.
  const session = () => ({ scope: "session" as const, sessionId: handle.sessionId });

  const state = {
    status: "paused" as Contracts.HandoffEndpointStatus,
    tokenRevoked: false,
    resolving: false,
    closed: false,
    snapshotSeq: 0,
    humanInteractionSeq: 0,
    viewportWidth: maxWidth,
    viewportHeight: maxHeight,
    lastRedactedUrl: "about:blank",
    serverOrigin: "",
  };
  const pendingInputs = new Set<Promise<void>>();
  // Handoff's own viewers on the control's shared screencast; resolving detaches only these.
  const viewers = new Set<ViewerHandle>();
  const detachViewers = () => {
    for (const viewer of [...viewers]) viewer.remove();
    viewers.clear();
  };

  let resolveOutcome!: (res: Contracts.HandoffResolution) => void;
  let resolutionSettled = false;
  const resolutionPromise = new Promise<Contracts.HandoffResolution>((resolve) => {
    resolveOutcome = (res) => {
      if (resolutionSettled) return;
      resolutionSettled = true;
      resolve(res);
    };
  });

  const buildResolution = (
    next: Contracts.HandoffResolution["status"],
    redactedUrl: string,
    profile: ProfileOutcome = { profileSaved: false },
  ): Contracts.HandoffResolution => ({
    handoffId,
    leaseId,
    status: next,
    reason,
    redactedUrl,
    resolvedAtMs: Date.now(),
    ...profile,
  });

  const emitAudit = (
    event: Omit<HandoffAuditEvent, "handoffId" | "leaseId" | "generation" | "atMs">,
  ): void => {
    try {
      options.onAudit?.({ ...event, handoffId, leaseId, generation: options.generation, atMs: Date.now() });
    } catch {
      // ignore audit listener errors

      debuglog("belljar")("handoff-session: Audit callback failed");
    }
  };

  return {
    state,
    handle,
    options,
    expiresAtMs,
    handoffId,
    leaseId,
    reason,
    token,
    tokenHash,
    profileSaveAvailable,
    session,
    pendingInputs,
    viewers,
    detachViewers,
    resolveOutcome,
    resolutionPromise,
    buildResolution,
    emitAudit,
  };
}
export function handoffPage(handoff: ReturnType<typeof prepareHandoff>) {
  const { state, handle, session, expiresAtMs, tokenHash, handoffId } = handoff;
  const readRedactedPageUrl = async (): Promise<string> => {
    try {
      const meta = await handle.runReadOnlyProbe<{ url: string; title: string }>({ kind: "page_location" });
      if (meta?.url) {
        state.lastRedactedUrl = redactUrl(meta.url);
        return state.lastRedactedUrl;
      }
    } catch {
      // fall back to Page.getFrameTree

      debuglog("belljar")("handoff-session: Page metadata unavailable");
    }
    try {
      const tree = await handle.dispatchGuardedCdp<{ frameTree?: { frame?: { url?: string } } }>(
        "Page.getFrameTree",
        undefined,
        session(),
      );
      if (tree.frameTree?.frame?.url) state.lastRedactedUrl = redactUrl(tree.frameTree.frame.url);
    } catch {
      // keep cached redacted URL

      debuglog("belljar")("handoff-session: Page URL unavailable");
    }
    return state.lastRedactedUrl;
  };

  const refreshViewportMetrics = async (): Promise<void> => {
    try {
      const metrics = await handle.dispatchGuardedCdp<{
        cssLayoutViewport?: { clientWidth?: number; clientHeight?: number };
        layoutViewport?: { clientWidth?: number; clientHeight?: number };
      }>("Page.getLayoutMetrics", undefined, session());
      const vp = metrics.cssLayoutViewport ?? metrics.layoutViewport;
      if (typeof vp?.clientWidth === "number" && vp.clientWidth > 0)
        state.viewportWidth = Math.round(vp.clientWidth);
      if (typeof vp?.clientHeight === "number" && vp.clientHeight > 0) {
        state.viewportHeight = Math.round(vp.clientHeight);
      }
    } catch {
      // keep default dimensions

      debuglog("belljar")("handoff-session: Handoff status probe failed");
    }
  };

  const isLeaseActive = (): boolean => {
    try {
      handle.assertControlActive();
      return true;
    } catch {
      return false;
    }
  };

  const verifyAuth = (rawToken: string | undefined): { ok: true } | { ok: false; reason: string } => {
    if (state.closed) return { ok: false, reason: "handoff_closed" };
    if (state.tokenRevoked) return { ok: false, reason: "token_revoked" };
    if (Date.now() > expiresAtMs) return { ok: false, reason: "token_expired" };
    if (!isLeaseActive()) return { ok: false, reason: "lease_inactive" };
    if (!rawToken || rawToken.trim().length === 0) return { ok: false, reason: "missing_handoff_token" };
    if (!safeTokenHashEqual(tokenHash, hashScopedToken(rawToken))) {
      return { ok: false, reason: "invalid_handoff_token" };
    }
    return OK;
  };

  const screencast = handle.screencast;
  const viewport = () =>
    screencast.streaming
      ? { width: screencast.width, height: screencast.height }
      : { width: state.viewportWidth, height: state.viewportHeight };

  const basePath = `/handoff/${handoffId}`;
  const viewPath = `${basePath}/view`;
  const statusPath = `${basePath}/status`;
  const streamPath = `${basePath}/stream`;
  const framePath = `${basePath}/frame`;
  const snapshotPath = `${basePath}/snapshot`;
  const inputPath = `${basePath}/input`;
  const resumePath = `${basePath}/resume`;
  const cancelPath = `${basePath}/cancel`;
  const getPaths = new Set([basePath, viewPath, statusPath, streamPath, framePath, snapshotPath]);
  const mutationPaths = new Set([inputPath, resumePath, cancelPath]);
  return {
    ...handoff,
    readRedactedPageUrl,
    refreshViewportMetrics,
    isLeaseActive,
    verifyAuth,
    screencast,
    viewport,
    basePath,
    viewPath,
    statusPath,
    streamPath,
    framePath,
    snapshotPath,
    inputPath,
    resumePath,
    cancelPath,
    getPaths,
    mutationPaths,
  };
}
export type ActiveHandoff = ReturnType<typeof handoffPage>;
export interface HandoffRequest {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  parsedUrl: URL;
  pathname: string;
  fail: (code: number, error: string, reason: string) => void;
  reauth: () => boolean;
  rawToken: string | undefined;
  notPaused: () => boolean;
}
