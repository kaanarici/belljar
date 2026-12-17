import { debuglog } from "node:util";
import { ActionRefusalError, decodeLiveViewInput, liveInputTurn } from "@belljar/contracts";
import {
  createLiveViewNonce,
  LiveViewerLimitError,
  liveViewPageHeaders,
  renderLiveViewPage,
} from "@belljar/runtime";
import { extractBearerToken } from "./auth.ts";
import { makeJsonResponse, readBoundedJson } from "./http-request.ts";
import type { DaemonLeaseManager } from "./leases.ts";
import { DaemonHttpError } from "./ops.ts";

const LIVE_HEARTBEAT_MS = 5_000;
const LIVE_INPUT_MAX_BYTES = 16 * 1024;
const LIVE_MAX_QUEUED_CHUNKS = 8;

/** SSE frames for one live-view grant; the grant is re-verified on every heartbeat. */
async function openLiveStream(
  manager: DaemonLeaseManager,
  leaseId: string,
  token: string,
): Promise<Response> {
  const auth = manager.access.authorizeLiveView(leaseId, token);
  const encoder = new TextEncoder();
  let open = true;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
  const pendingChunks: string[] = [];
  let viewer: { remove: () => void } | undefined;
  const stop = (): void => {
    if (!open) return;
    open = false;
    clearInterval(heartbeat);
    viewer?.remove();
    releaseHuman();
    if (streamController) {
      try {
        streamController.close();
      } catch {
        // already closed by the client

        debuglog("belljar")("live-route: Could not close live stream");
      }
    }
  };
  const write = (chunk: string): void => {
    if (!open) throw new Error("live_stream_closed");
    if (!streamController) {
      if (pendingChunks.length < LIVE_MAX_QUEUED_CHUNKS) pendingChunks.push(chunk);
      return;
    }
    // Slow consumer: drop rather than buffer unbounded frames.
    if ((streamController.desiredSize ?? 0) < -LIVE_MAX_QUEUED_CHUNKS) return;
    streamController.enqueue(encoder.encode(chunk));
  };
  // An interactive viewer's stream is a channel of that person: losing the last one leaves their interval held.
  const dropChannel =
    auth.mode === "interactive" ? auth.runtime.writers.addChannel(auth.grantId, () => stop()) : undefined;
  const releaseHuman = (): void => {
    if (!dropChannel) return;
    dropChannel();
    auth.runtime.writers.release(auth.grantId);
  };
  try {
    viewer = await auth.runtime.addLiveViewer(
      { write, end: () => stop() },
      {
        ttlMs: Math.max(1, auth.expiresAtMs - Date.now()),
        tokenId: auth.grantId,
        ...(auth.fps ? { minFrameIntervalMs: Math.round(1000 / auth.fps) } : {}),
      },
    );
  } catch (err) {
    if (err instanceof LiveViewerLimitError) {
      throw new DaemonHttpError(429, "capacity_refused", "too_many_live_viewers", 1_000);
    }
    throw err;
  }
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      streamController = controller;
      if (!open) {
        try {
          controller.close();
        } catch {
          // already closed

          debuglog("belljar")("live-route: Could not close expired stream");
        }
        return;
      }
      write(": connected\n\n");
      for (const chunk of pendingChunks.splice(0)) {
        write(chunk);
      }
      heartbeat = setInterval(() => {
        try {
          manager.access.authorizeLiveView(leaseId, token);
          write(": ping\n\n");
        } catch {
          stop();
        }
      }, LIVE_HEARTBEAT_MS);
    },
    cancel() {
      stop();
    },
  });
  return new Response(body, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      "x-accel-buffering": "no",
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
        // The person closes their own open interval, so automation continues without review. After a stop or a
        // lost channel the gate refuses (409): the token cannot tell the person from the agent that issued it.
        const interval = runtime.writers.finish(grantId);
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
        throw new DaemonHttpError(409, "bad_request", `action_refused:${error.reason}`);
      }
      throw error;
    }
  }
  throw new DaemonHttpError(405, "bad_request", "method_not_allowed");
}
