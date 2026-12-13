import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import http from "node:http";
import type net from "node:net";
import {
  type BrowserControl,
  decodeLiveViewInput,
  type EncryptedProfileMetadata,
  generateScopedTokenSecret,
  type HandoffEndpointStatus,
  type HandoffInputEvent,
  type HandoffReason,
  type HandoffResolution,
  type HandoffStatusSnapshot,
  hashScopedToken,
  safeTokenHashEqual,
} from "@belljar/contracts";
import { redactUrl } from "@belljar/engine";
import {
  dispatchHumanInput,
  extractRequestToken,
  getGuardedControlBridge,
  type RawSnapshotResult,
  type SharedScreencast,
} from "@belljar/engine/internal";

const HANDOFF_UI_TEMPLATE = readFileSync(new URL("./handoff-ui.html", import.meta.url), "utf8");
const handoffUiCsp = (nonce: string) =>
  `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'`;

const DEFAULT_HANDOFF_TTL_MS = 5 * 60_000;

import type { HandoffPageSnapshot } from "./handoff-http.ts";

export type { HandoffPageSnapshot };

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
  inputType?: HandoffInputEvent["type"];
  atMs: number;
}

export interface HandoffResumeContext {
  saveProfile: boolean;
  humanInteractionSeq: number;
}

export interface HandoffResumeResult {
  profileSaved?: boolean;
  profileMetadata?: EncryptedProfileMetadata;
}

export interface HandoffServerOptions {
  control: BrowserControl;
  leaseId: string;
  generation: number;
  reason?: HandoffReason;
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
  onHumanInput?: (seq: number, event: HandoffInputEvent) => void;
  onAudit?: (event: HandoffAuditEvent) => void;
}

export interface HandoffServer {
  readonly handoffId: string;
  readonly leaseId: string;
  readonly generation: number;
  readonly reason: HandoffReason;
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
  readonly status: HandoffEndpointStatus;
  readonly isClosed: boolean;
  readonly activeViewers: number;
  readonly humanInteractionSeq: number;
  waitForResolution(): Promise<HandoffResolution>;
  close(): Promise<void>;
}

type ProfileOutcome = Pick<HandoffResolution, "profileSaved" | "profileMetadata">;
type ViewerHandle = Awaited<ReturnType<SharedScreencast["addSink"]>>;

const OK = { ok: true } as const;

import {
  errorReason,
  isCrossOriginBrowserMutation,
  NO_STORE_HEADERS,
  parseSnapshotQuery,
  readJsonObjectBody,
  sanitizeHandoffSnapshot,
  writeJson,
} from "./handoff-http.ts";

function prepareHandoff(options: HandoffServerOptions) {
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
  const reason: HandoffReason = options.reason ?? "manual";
  const { token, tokenHash } = generateScopedTokenSecret("handoff");
  const maxWidth = options.maxWidth ?? 1280;
  const maxHeight = options.maxHeight ?? 720;
  const profileSaveAvailable = Boolean(options.profileSaveAvailable);
  // sessionId follows the active tab, so read it fresh for every call.
  const session = () => ({ scope: "session" as const, sessionId: handle.sessionId });

  const state = {
    status: "paused" as HandoffEndpointStatus,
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

  let resolveOutcome!: (res: HandoffResolution) => void;
  let resolutionSettled = false;
  const resolutionPromise = new Promise<HandoffResolution>((resolve) => {
    resolveOutcome = (res) => {
      if (resolutionSettled) return;
      resolutionSettled = true;
      resolve(res);
    };
  });

  const buildResolution = (
    next: HandoffResolution["status"],
    redactedUrl: string,
    profile: ProfileOutcome = { profileSaved: false },
  ): HandoffResolution => ({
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
function handoffPage(handoff: ReturnType<typeof prepareHandoff>) {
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
type ActiveHandoff = ReturnType<typeof handoffPage>;
interface HandoffRequest {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  parsedUrl: URL;
  pathname: string;
  fail: (code: number, error: string, reason: string) => void;
  reauth: () => boolean;
  rawToken: string | undefined;
  notPaused: () => boolean;
}
function createHandoffListener(handoff: ActiveHandoff) {
  const {
    state,
    mutationPaths,
    getPaths,
    emitAudit,
    viewPath,
    expiresAtMs,
    isLeaseActive,
    verifyAuth,
    basePath,
  } = handoff;
  return http.createServer(async (req, res) => {
    const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const safePath = redactUrl(`${parsedUrl.pathname}${parsedUrl.search}`);
    const pathname = parsedUrl.pathname;
    const method = (req.method ?? "GET").toUpperCase();
    const isMutationPath = mutationPaths.has(pathname);
    const allowedMethod = isMutationPath ? "POST" : getPaths.has(pathname) ? "GET" : undefined;
    const fail = (code: number, error: string, reason: string) => writeJson(res, code, { error, reason });
    const rejectMethod = (allow: string) => writeJson(res, 405, { error: "method_not_allowed" }, { allow });
    const serveUi = (path: string) => {
      emitAudit({ type: "ui_served", path });
      const nonce = randomBytes(16).toString("base64");
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        ...NO_STORE_HEADERS,
        "x-frame-options": "DENY",
        "x-content-type-options": "nosniff",
        "content-security-policy": handoffUiCsp(nonce),
      });
      res.end(HANDOFF_UI_TEMPLATE.replaceAll("__CSP_NONCE__", nonce));
    };

    if (isMutationPath && method === "POST" && isCrossOriginBrowserMutation(req, state.serverOrigin)) {
      emitAudit({ type: "http_rejected", path: safePath, reason: "cross_origin_mutation_blocked" });
      return fail(403, "forbidden", "cross_origin_mutation_blocked");
    }

    if (pathname === viewPath) {
      if (method !== "GET") return rejectMethod("GET");
      if (state.closed || state.tokenRevoked || Date.now() > expiresAtMs || !isLeaseActive()) {
        emitAudit({ type: "http_rejected", path: viewPath, reason: "handoff_inactive" });
        return fail(401, "unauthorized", "handoff_inactive");
      }
      return serveUi(viewPath);
    }

    const rawToken = extractRequestToken(req, parsedUrl, !isMutationPath);
    const auth = verifyAuth(rawToken);
    if (!auth.ok) {
      emitAudit({ type: "http_rejected", path: safePath, reason: auth.reason });
      return fail(401, "unauthorized", auth.reason);
    }
    if (allowedMethod !== undefined && method !== allowedMethod) return rejectMethod(allowedMethod);

    // Re-verify after every await: the token can be revoked or expire while we wait.
    const reauth = (): boolean => {
      const check = verifyAuth(rawToken);
      if (!check.ok) fail(401, "unauthorized", check.reason);
      return check.ok;
    };
    const notPaused = (): boolean => {
      const blocked = state.status !== "paused" || state.resolving;
      if (blocked) fail(409, "conflict", "handoff_not_paused");
      return blocked;
    };

    if (pathname === basePath) return serveUi(basePath);

    const request = { req, res, parsedUrl, pathname, fail, reauth, rawToken, notPaused };
    if (isMutationPath) return handleHandoffMutation(handoff, request);
    return handleHandoffRead(handoff, request);
  });
}
async function handleHandoffRead(handoff: ActiveHandoff, request: HandoffRequest) {
  const {
    state,
    statusPath,
    readRedactedPageUrl,
    handoffId,
    leaseId,
    reason,
    expiresAtMs,
    viewport,
    profileSaveAvailable,
    framePath,
    screencast,
    snapshotPath,
    handle,
    emitAudit,
    streamPath,
    viewers,
    tokenHash,
    verifyAuth,
  } = handoff;
  const { pathname, reauth, res, parsedUrl, fail, req, rawToken } = request;
  if (pathname === statusPath) {
    const redactedUrl = await readRedactedPageUrl();
    if (!reauth()) return;
    const snapshot: HandoffStatusSnapshot = {
      handoffId,
      leaseId,
      status: state.status,
      reason,
      redactedUrl,
      expiresAtMs,
      humanInteractionSeq: state.humanInteractionSeq,
      viewport: viewport(),
      profileSaveAvailable,
    };
    return writeJson(res, 200, snapshot);
  }

  if (pathname === framePath) {
    const frame = await screencast.frame();
    if (!reauth()) return;
    if (!frame) {
      res.writeHead(204, { "cache-control": "no-store" });
      res.end();
      return;
    }
    const bytes = Buffer.from(frame.data, "base64");
    res.writeHead(200, {
      "content-type": "image/jpeg",
      ...NO_STORE_HEADERS,
      "content-length": String(bytes.byteLength),
    });
    res.end(bytes);
    return;
  }

  if (pathname === snapshotPath) {
    const parsedQuery = parseSnapshotQuery(parsedUrl.searchParams);
    if (!parsedQuery.ok) return fail(400, "invalid_request", parsedQuery.reason);
    const startedPerf = performance.now();
    const capturedAtMs = Date.now();
    try {
      const raw = await handle.runReadOnlyProbe<RawSnapshotResult>({
        kind: "snapshot",
        options: parsedQuery.options,
      });
      if (!reauth()) return;
      const snapshotMs = Math.max(1, Math.round(performance.now() - startedPerf));
      state.snapshotSeq += 1;
      const snapshot = sanitizeHandoffSnapshot(raw, {
        handoffId,
        leaseId,
        snapshotId: state.snapshotSeq,
        snapshotMs,
        capturedAtMs,
      });
      state.lastRedactedUrl = snapshot.redactedUrl;
      emitAudit({ type: "snapshot_captured", path: snapshotPath });
      writeJson(res, 200, snapshot);
    } catch (error) {
      if (reauth()) fail(500, "snapshot_failed", errorReason(error));
    }
    return;
  }

  if (pathname === streamPath) {
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      ...NO_STORE_HEADERS,
      connection: "keep-alive",
    });
    res.write(": connected\n\n");
    let viewer: ViewerHandle | undefined;
    req.on("close", () => viewer?.remove());
    const sink = {
      write: (chunk: string) => {
        if (res.writableEnded || res.destroyed) throw new Error("viewer_closed");
        res.write(chunk);
      },
      end: () => {
        if (viewer) viewers.delete(viewer);
        if (!res.writableEnded) res.end();
        res.destroy();
      },
    };
    try {
      viewer = await screencast.addSink(sink, Math.max(1, expiresAtMs - Date.now()), { tokenHash });
    } catch {
      res.destroy();
      return;
    }
    if (req.destroyed || !verifyAuth(rawToken).ok || state.status !== "paused" || state.resolving) {
      viewer.remove();
      return;
    }
    viewers.add(viewer);
    emitAudit({ type: "stream_connected", path: streamPath });
    return;
  }
  writeJson(res, 404, { error: "not_found" });
}
async function handleHandoffMutation(handoff: ActiveHandoff, request: HandoffRequest) {
  const {
    state,
    inputPath,
    pendingInputs,
    verifyAuth,
    handle,
    viewport,
    options,
    emitAudit,
    resumePath,
    cancelPath,
    profileSaveAvailable,
    readRedactedPageUrl,
    detachViewers,
    buildResolution,
    resolveOutcome,
    handoffId,
    leaseId,
    reason,
    expiresAtMs,
  } = handoff;
  const { pathname, notPaused, req, reauth, fail, rawToken, res } = request;
  if (pathname === inputPath) {
    if (notPaused()) return;
    const parsedBody = await readJsonObjectBody(req, false);
    if (!reauth() || notPaused()) return;
    if (!parsedBody.ok) return fail(parsedBody.status, "invalid_request", parsedBody.reason);
    const decoded = decodeLiveViewInput(parsedBody.value);
    if (!decoded.ok) return fail(400, "invalid_request", decoded.reason);
    const event = decoded.value;
    let resolveTracked!: () => void;
    const trackedInput = new Promise<void>((resolve) => {
      resolveTracked = resolve;
    });
    pendingInputs.add(trackedInput);
    try {
      // Re-checked before every CDP step so a revoke or resolution mid-gesture stops it there.
      const allowed = () => verifyAuth(rawToken).ok && state.status === "paused";
      const { dispatched } = await dispatchHumanInput(handle, event, {
        beforeEachStep: allowed,
        viewportSize: viewport,
      });
      if (!reauth()) return;
      if (!dispatched) return fail(409, "conflict", "handoff_not_paused");
      state.humanInteractionSeq += 1;
      const currentSeq = state.humanInteractionSeq;
      try {
        options.onHumanInput?.(currentSeq, event);
      } catch {
        // ignore human input hook errors
      }
      emitAudit({ type: "input_dispatched", path: inputPath, inputType: event.type });
      writeJson(res, 200, { ok: true, type: event.type, humanInteractionSeq: currentSeq });
    } catch (error) {
      if (reauth()) fail(500, "input_failed", errorReason(error));
    } finally {
      pendingInputs.delete(trackedInput);
      resolveTracked();
    }
    return;
  }

  if (pathname === resumePath || pathname === cancelPath) {
    const resuming = pathname === resumePath;
    const parsedBody = await readJsonObjectBody(req, true);
    if (!reauth()) return;
    if (!parsedBody.ok) return fail(parsedBody.status, "invalid_request", parsedBody.reason);
    const requestedSave = parsedBody.value.saveProfile;
    if (resuming && requestedSave !== undefined && typeof requestedSave !== "boolean") {
      return fail(400, "invalid_request", "saveProfile_must_be_boolean");
    }
    if (notPaused()) return;

    // Block new input, then let in-flight input finish before resolving.
    state.resolving = true;
    if (pendingInputs.size > 0) await Promise.allSettled([...pendingInputs]);
    const reauthOrRelease = (): boolean => {
      if (reauth()) return true;
      state.resolving = false;
      return false;
    };

    let profile: ProfileOutcome = { profileSaved: false };
    if (resuming) {
      if (!reauthOrRelease()) return;
      const saveProfile = typeof requestedSave === "boolean" ? requestedSave : profileSaveAvailable;
      let result: HandoffResumeResult | undefined;
      try {
        if (options.onResume)
          result = await options.onResume({ saveProfile, humanInteractionSeq: state.humanInteractionSeq });
      } catch (error) {
        state.resolving = false;
        if (reauth()) fail(500, "resume_failed", errorReason(error));
        return;
      }
      profile = {
        profileSaved: Boolean(result?.profileSaved ?? result?.profileMetadata),
        ...(result?.profileMetadata ? { profileMetadata: result.profileMetadata } : {}),
      };
    }

    const redactedUrl = await readRedactedPageUrl();
    if (!reauthOrRelease()) return;

    const next = resuming ? "resumed" : "cancelled";
    state.status = next;
    state.tokenRevoked = true;
    state.resolving = false;
    detachViewers();
    if (!resuming && options.onCancel) {
      try {
        await options.onCancel({ humanInteractionSeq: state.humanInteractionSeq });
      } catch {
        // ignore callback errors on cancel
      }
    }
    const resolution = buildResolution(next, redactedUrl, profile);
    emitAudit({ type: next, path: pathname });
    resolveOutcome(resolution);
    return writeJson(res, 200, {
      ok: true,
      handoffId,
      leaseId,
      status: next,
      reason,
      redactedUrl,
      expiresAtMs,
      ...(resuming ? profile : {}),
    });
  }

  writeJson(res, 404, { error: "not_found" });
}
export async function createHandoffServer(options: HandoffServerOptions): Promise<HandoffServer> {
  const handoff = handoffPage(prepareHandoff(options));
  await Promise.all([handoff.readRedactedPageUrl(), handoff.refreshViewportMetrics()]);
  const server = createHandoffListener(handoff);
  const {
    state,
    emitAudit,
    basePath,
    resolveOutcome,
    buildResolution,
    detachViewers,
    handle,
    expiresAtMs,
    handoffId,
    leaseId,
    reason,
    statusPath,
    streamPath,
    framePath,
    snapshotPath,
    inputPath,
    resumePath,
    cancelPath,
    token,
    tokenHash,
    viewers,
    resolutionPromise,
  } = handoff;
  server.on("upgrade", (_req, socket) => {
    socket.write("HTTP/1.1 405 Method Not Allowed\r\nConnection: close\r\n\r\n");
    socket.destroy();
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as net.AddressInfo).port;
  const origin = `http://127.0.0.1:${port}`;
  state.serverOrigin = origin.toLowerCase();

  let ttlTimer: ReturnType<typeof setTimeout> | undefined;
  let unsubscribeControlClose: () => void = () => {};

  const closeInternal = async (markExpired: boolean): Promise<void> => {
    if (state.closed) return;
    state.closed = true;
    state.tokenRevoked = true;
    clearTimeout(ttlTimer);
    ttlTimer = undefined;
    unsubscribeControlClose();
    if (state.status === "paused") {
      state.status = "expired";
      if (markExpired) {
        emitAudit({ type: "expired", path: basePath });
        try {
          if (options.onExpire) await options.onExpire();
        } catch {
          // ignore
        }
      }
      resolveOutcome(buildResolution("expired", state.lastRedactedUrl));
    }
    detachViewers();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
  };

  const expireAndClose = (): Promise<void> => closeInternal(true);

  unsubscribeControlClose = handle.onClose(() => {
    void expireAndClose();
  });

  ttlTimer = setTimeout(
    () => {
      void expireAndClose();
    },
    Math.max(1, expiresAtMs - Date.now()),
  );

  return {
    handoffId,
    leaseId,
    generation: options.generation,
    reason,
    port,
    url: `${origin}${basePath}`,
    statusUrl: `${origin}${statusPath}`,
    streamUrl: `${origin}${streamPath}`,
    frameUrl: `${origin}${framePath}`,
    snapshotUrl: `${origin}${snapshotPath}`,
    inputUrl: `${origin}${inputPath}`,
    resumeUrl: `${origin}${resumePath}`,
    cancelUrl: `${origin}${cancelPath}`,
    token,
    tokenHash,
    expiresAtMs,
    get status(): HandoffEndpointStatus {
      return state.status;
    },
    get isClosed(): boolean {
      return state.closed;
    },
    get activeViewers(): number {
      for (const viewer of viewers) if (!viewer.isActive()) viewers.delete(viewer);
      return viewers.size;
    },
    get humanInteractionSeq(): number {
      return state.humanInteractionSeq;
    },
    waitForResolution(): Promise<HandoffResolution> {
      return resolutionPromise;
    },
    close(): Promise<void> {
      return closeInternal(false);
    },
  };
}
