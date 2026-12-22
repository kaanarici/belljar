import { ActionRefusalError, decodeLiveViewInput, liveInputTurn, liveStreamBody } from "@belljar/contracts";
import { createBoundedWebSseStream } from "@belljar/engine/internal";
import {
  createLiveViewNonce,
  LiveViewerLimitError,
  liveViewPageHeaders,
  renderLiveViewPage,
} from "@belljar/runtime";
import { extractBearerToken } from "./auth.ts";
import { makeJsonResponse, readBoundedJson } from "./http-request.ts";
import type { DaemonLeaseManager } from "./leases.ts";
import { handleRecordingRoute } from "./live-recording.ts";
import { DaemonHttpError } from "./ops.ts";

const LIVE_HEARTBEAT_MS = 5_000;
const LIVE_INPUT_MAX_BYTES = 16 * 1024;

/** SSE frames for one live-view grant; the grant is re-verified on every heartbeat. */
async function openLiveStream(
  manager: DaemonLeaseManager,
  leaseId: string,
  token: string,
): Promise<Response> {
  const auth = manager.access.authorizeLiveView(leaseId, token);
  let open = true;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let viewer: { remove: () => void } | undefined;
  // An interactive viewer's stream is a channel of that person: losing the last one leaves their interval held.
  const dropChannel =
    auth.mode === "interactive" ? auth.runtime.writers.addChannel(auth.grantId, () => stop()) : undefined;
  const releaseHuman = (): void => {
    if (!dropChannel) return;
    dropChannel();
    auth.runtime.writers.release(auth.grantId);
  };
  const bounded = createBoundedWebSseStream({
    initialComment: ": connected\n\n",
    onEnd: () => stop(),
  });
  const stop = (): void => {
    if (!open) return;
    open = false;
    clearInterval(heartbeat);
    viewer?.remove();
    releaseHuman();
    bounded.sink.end();
  };
  try {
    viewer = await auth.runtime.addLiveViewer(bounded.sink, {
      ttlMs: Math.max(1, auth.expiresAtMs - Date.now()),
      tokenId: auth.grantId,
      ...(auth.fps ? { minFrameIntervalMs: Math.round(1000 / auth.fps) } : {}),
    });
  } catch (err) {
    stop();
    if (err instanceof LiveViewerLimitError) {
      throw new DaemonHttpError(429, "capacity_refused", "too_many_live_viewers", 1_000);
    }
    throw err;
  }
  heartbeat = setInterval(() => {
    try {
      manager.access.authorizeLiveView(leaseId, token);
      bounded.sink.write(": ping\n\n");
    } catch {
      stop();
    }
  }, LIVE_HEARTBEAT_MS);
  heartbeat.unref?.();
  return new Response(liveStreamBody(bounded.stream), {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      "x-accel-buffering": "no",
      connection: "close",
      "x-belljar-live-view": auth.mode,
    },
  });
}

export async function handleLiveRoute(
  req: Request,
  subPath: string,
  leaseId: string,
  manager: DaemonLeaseManager,
  requestId: string,
): Promise<Response> {
  if (req.method === "GET" && subPath === "/live") {
    const nonce = createLiveViewNonce();
    return new Response(renderLiveViewPage(nonce), { status: 200, headers: liveViewPageHeaders(nonce) });
  }
  if (subPath === "/live/recording" || subPath.startsWith("/live/recording/")) {
    return handleRecordingRoute(req, subPath, leaseId, manager, requestId);
  }
  const token = extractBearerToken(req);
  if (req.method === "GET" && subPath === "/live/stream") {
    return openLiveStream(manager, leaseId, token ?? "");
  }
  if (req.method === "GET" && subPath === "/live/frame") {
    const frame = await manager.access.authorizeLiveView(leaseId, token).runtime.liveFrame();
    manager.access.authorizeLiveView(leaseId, token);
    if (!frame) return new Response(null, { status: 204, headers: { "x-request-id": requestId } });
    return new Response(Buffer.from(frame.data, "base64"), {
      status: 200,
      headers: { "content-type": "image/jpeg", "cache-control": "no-store", "x-request-id": requestId },
    });
  }
  if (req.method === "POST" && (subPath === "/live/input" || subPath === "/live/return")) {
    const auth = manager.access.authorizeLiveView(leaseId, token);
    if (auth.mode !== "interactive") {
      throw new DaemonHttpError(403, "forbidden", "live_view_watch_only");
    }
    const body = await readBoundedJson(req, LIVE_INPUT_MAX_BYTES);
    const { runtime, grantId } = manager.access.authorizeLiveView(leaseId, token);
    try {
      if (subPath === "/live/return") {
        // The person hands control back, so automation continues without review. After a stop or a lost
        // channel the gate refuses (409). The token cannot tell the person from the code that issued it.
        const interval = runtime.writers.returnControl(grantId);
        return makeJsonResponse(200, { ok: true, turn: runtime.writers.turn, interval }, requestId);
      }
      const decoded = decodeLiveViewInput(body);
      if (!decoded.ok) {
        throw new DaemonHttpError(400, "bad_request", decoded.reason);
      }
      const result = await runtime.dispatchHumanInput(decoded.value, {
        id: grantId,
        turn: liveInputTurn(body),
      });
      return makeJsonResponse(200, { ok: true, ...result }, requestId);
    } catch (error) {
      if (error instanceof ActionRefusalError) {
        const status = error.reason === "unknown_key" ? 400 : 409;
        throw new DaemonHttpError(status, "bad_request", `action_refused:${error.reason}`);
      }
      throw error;
    }
  }
  throw new DaemonHttpError(405, "bad_request", "method_not_allowed");
}
