// SPDX-License-Identifier: Apache-2.0
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import type net from "node:net";
import {
  ActionRefusalError,
  decodeLiveViewInput,
  type HandoffEndpointStatus,
  type HandoffResolution,
  type HandoffStatusSnapshot,
  liveInputTurn,
} from "@belljar/contracts";
import { redactUrl } from "@belljar/engine";
import { dispatchHumanInput, extractRequestToken, type RawSnapshotResult } from "@belljar/engine/internal";
import type { HandoffPageSnapshot } from "./handoff-http.ts";
import * as HandoffHttp from "./handoff-http.ts";
import * as HandoffSession from "./handoff-session.ts";

export type { HandoffPageSnapshot };

function createHandoffListener(handoff: HandoffSession.ActiveHandoff) {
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
    const fail = (code: number, error: string, reason: string) =>
      HandoffHttp.writeJson(res, code, { error, reason });
    const rejectMethod = (allow: string) =>
      HandoffHttp.writeJson(res, 405, { error: "method_not_allowed" }, { allow });
    const serveUi = (path: string) => {
      emitAudit({ type: "ui_served", path });
      const nonce = randomBytes(16).toString("base64");
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        ...HandoffHttp.NO_STORE_HEADERS,
        "x-frame-options": "DENY",
        "x-content-type-options": "nosniff",
        "content-security-policy": HandoffSession.handoffUiCsp(nonce),
      });
      res.end(HandoffSession.HANDOFF_UI_TEMPLATE.replaceAll("__CSP_NONCE__", nonce));
    };

    if (
      isMutationPath &&
      method === "POST" &&
      HandoffHttp.isCrossOriginBrowserMutation(req, state.serverOrigin)
    ) {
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
async function handleHandoffRead(
  handoff: HandoffSession.ActiveHandoff,
  request: HandoffSession.HandoffRequest,
) {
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
    return HandoffHttp.writeJson(res, 200, snapshot);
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
      ...HandoffHttp.NO_STORE_HEADERS,
      "content-length": String(bytes.byteLength),
    });
    res.end(bytes);
    return;
  }

  if (pathname === snapshotPath) {
    const parsedQuery = HandoffHttp.parseSnapshotQuery(parsedUrl.searchParams);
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
      const snapshot = HandoffHttp.sanitizeHandoffSnapshot(raw, {
        handoffId,
        leaseId,
        snapshotId: state.snapshotSeq,
        snapshotMs,
        capturedAtMs,
      });
      state.lastRedactedUrl = snapshot.redactedUrl;
      emitAudit({ type: "snapshot_captured", path: snapshotPath });
      HandoffHttp.writeJson(res, 200, snapshot);
    } catch (error) {
      if (reauth()) fail(500, "snapshot_failed", HandoffHttp.errorReason(error));
    }
    return;
  }

  if (pathname === streamPath) {
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      ...HandoffHttp.NO_STORE_HEADERS,
      connection: "keep-alive",
    });
    res.write(": connected\n\n");
    let viewer: HandoffSession.ViewerHandle | undefined;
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
  HandoffHttp.writeJson(res, 404, { error: "not_found" });
}
async function handleHandoffMutation(
  handoff: HandoffSession.ActiveHandoff,
  request: HandoffSession.HandoffRequest,
) {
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
    const parsedBody = await HandoffHttp.readJsonObjectBody(req, false);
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
      // The lease's writer gate decides; auth and the ticket are re-checked before every CDP step.
      using ticket = handle.writers.enter({ kind: "human", id: handoffId }, liveInputTurn(parsedBody.value));
      const { dispatched } = await dispatchHumanInput(handle, event, {
        beforeEachStep: () => {
          if (!verifyAuth(rawToken).ok || !ticket.live()) return false;
          ticket.wrote();
          return true;
        },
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
      HandoffHttp.writeJson(res, 200, { ok: true, type: event.type, humanInteractionSeq: currentSeq });
    } catch (error) {
      if (error instanceof ActionRefusalError) fail(409, "conflict", error.reason);
      else if (reauth()) fail(500, "input_failed", HandoffHttp.errorReason(error));
    } finally {
      pendingInputs.delete(trackedInput);
      resolveTracked();
    }
    return;
  }

  if (pathname === resumePath || pathname === cancelPath) {
    const resuming = pathname === resumePath;
    const parsedBody = await HandoffHttp.readJsonObjectBody(req, true);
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

    let profile: HandoffSession.ProfileOutcome = { profileSaved: false };
    if (resuming) {
      if (!reauthOrRelease()) return;
      const saveProfile = typeof requestedSave === "boolean" ? requestedSave : profileSaveAvailable;
      let result: HandoffSession.HandoffResumeResult | undefined;
      try {
        if (options.onResume)
          result = await options.onResume({ saveProfile, humanInteractionSeq: state.humanInteractionSeq });
      } catch (error) {
        state.resolving = false;
        if (reauth()) fail(500, "resume_failed", HandoffHttp.errorReason(error));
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
    // The person's own resume is the explicit outcome of their open interval; a cancel leaves any writes held,
    // and so does a stop or a lost channel, which only a reviewed resume continues.
    const own = handle.writers.interval;
    if (resuming && own?.writer.id === handoffId && own.state === "open" && !handle.writers.stopped)
      handle.writers.finish(handoffId);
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
    return HandoffHttp.writeJson(res, 200, {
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

  HandoffHttp.writeJson(res, 404, { error: "not_found" });
}
export async function createHandoffServer(
  options: HandoffSession.HandoffServerOptions,
): Promise<HandoffSession.HandoffServer> {
  const handoff = HandoffSession.handoffPage(HandoffSession.prepareHandoff(options));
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
