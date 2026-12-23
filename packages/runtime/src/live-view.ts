import { once } from "node:events";
import http from "node:http";
import type net from "node:net";
import {
  ActionRefusalError,
  BelljarError,
  type BrowserControl,
  decodeLiveViewInput,
  type HandoffInputEvent,
  type LiveViewMode,
  liveInputTurn,
  safeTokenHashEqual,
} from "@belljar/contracts";
import {
  createBoundedHttpSseSink,
  dispatchHumanInput as dispatchEngineHumanInput,
  extractRequestToken,
  getGuardedControlBridge,
  leaseUse,
  ScreencastSubscriberLimitError,
  type SharedScreencast,
  wrapSinkWithEnd,
} from "@belljar/engine/internal";
import { type LiveViewLeaseRef, type LiveViewToken, LiveViewTokenStore } from "./live-tokens.ts";
import { createLiveViewNonce, liveViewPageHeaders, renderLiveViewPage } from "./live-view-page.ts";

const LIVE_INPUT_MAX_BYTES = 16 * 1024;
export const MAX_LIVE_VIEWERS = 16;

type ScreencastSink = Parameters<SharedScreencast["addSink"]>[0];
type ScreencastSinkOptions = NonNullable<Parameters<SharedScreencast["addSink"]>[2]>;
export type LiveViewerHandle = Awaited<ReturnType<SharedScreencast["addSink"]>>;

export class LiveViewerLimitError extends BelljarError {
  readonly code = "LIVE_VIEWER_LIMIT" as const;
  constructor() {
    super(`live view is limited to ${MAX_LIVE_VIEWERS} concurrent viewers`, { retryable: true });
    this.name = "LiveViewerLimitError";
  }
}

/**
 * Adds one SSE viewer to the control's single shared screencast and tracks it in `viewers` (the
 * caller's own set, so detaching them never touches other subscribers). Refuses with
 * `LiveViewerLimitError` past `MAX_LIVE_VIEWERS` own viewers or when the shared stream is full.
 */
export async function joinLiveView(
  screencast: SharedScreencast,
  viewers: Set<LiveViewerHandle>,
  sink: ScreencastSink,
  ttlMs: number,
  options: ScreencastSinkOptions = {},
): Promise<LiveViewerHandle> {
  if (viewers.size >= MAX_LIVE_VIEWERS) throw new LiveViewerLimitError();
  let viewer: LiveViewerHandle | undefined;
  const end = () => {
    if (viewer) viewers.delete(viewer);
    sink.end();
  };
  try {
    viewer = await screencast.addSink(wrapSinkWithEnd(sink, end), ttlMs, options);
  } catch (error) {
    throw error instanceof ScreencastSubscriberLimitError ? new LiveViewerLimitError() : error;
  }
  if (viewer.isActive()) viewers.add(viewer);
  return viewer;
}

export function removeLiveViewers(viewers: Set<LiveViewerHandle>): void {
  for (const viewer of [...viewers]) viewer.remove();
  viewers.clear();
}

export { createLiveViewNonce, liveViewPageHeaders, renderLiveViewPage } from "./live-view-page.ts";
/**
 * Forwards one input as the person `writer.id`: it claims or continues that person's interval through the
 * lease's writer gate, and every CDP command needs the ticket to still be live (stop, revoke, take-back).
 */
export async function dispatchHumanInput(
  control: BrowserControl,
  event: HandoffInputEvent,
  writer: { id: string; turn?: number },
): Promise<{ turn: number }> {
  const handle = getGuardedControlBridge(control);
  if (!handle) throw new Error("Live input requires an active CDP session bridge");
  handle.assertControlMutation("liveInput");
  using ticket = handle.writers.enter({ kind: "human", id: writer.id }, writer.turn);
  const { screencast } = handle;
  const { dispatched } = await dispatchEngineHumanInput(handle, event, {
    beforeEachStep: () => {
      if (!ticket.live()) return false;
      ticket.wrote();
      return true;
    },
    viewportSize: () => ({ width: screencast.width, height: screencast.height }),
  });
  if (!dispatched) throw new ActionRefusalError("controller_busy", "Control was taken back mid-gesture");
  return { turn: ticket.turn };
}

export interface LiveViewServerOptions {
  control: BrowserControl;
  lease: LiveViewLeaseRef;
  tokenStore?: LiveViewTokenStore;
  /** @deprecated Ignored: the control's single shared screencast owns stream settings. */
  quality?: number;
  /** @deprecated Ignored: the control's single shared screencast owns stream settings. */
  maxWidth?: number;
  /** @deprecated Ignored: the control's single shared screencast owns stream settings. */
  maxHeight?: number;
  /** @deprecated Ignored: the control's single shared screencast owns stream settings. */
  everyNthFrame?: number;
  /** Per-viewer frame cap. */
  fps?: number;
  /** Called after each accepted interactive input; returns the new human interaction sequence. */
  onHumanInput?: () => number;
}

export interface LiveViewServer {
  readonly leaseId: string;
  readonly generation: number;
  readonly port: number;
  /** Embeddable viewer page; append `#token=<token>`. */
  readonly pageUrl: string;
  readonly streamUrl: string;
  readonly frameUrl: string;
  readonly inputUrl: string;
  readonly isClosed: boolean;
  readonly activeViewers: number;
  issueToken(ttlMs?: number, mode?: LiveViewMode): LiveViewToken;
  revokeToken(tokenIdOrHash: string): boolean;
  close(): Promise<void>;
}

const json = (res: http.ServerResponse, status: number, body: unknown): void => {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
};

const deny = (res: http.ServerResponse, reason: string): void =>
  json(res, 401, { error: "unauthorized", reason });

function viewerAuthorization(
  options: LiveViewServerOptions,
  handle: NonNullable<ReturnType<typeof getGuardedControlBridge>>,
  tokenStore: LiveViewTokenStore,
  isClosed: () => boolean,
) {
  // Re-checked after every await: lease, generation, revocation, and expiry can change mid-request.
  const authorize = (rawToken: string | undefined): ReturnType<LiveViewTokenStore["verify"]> => {
    if (isClosed()) return { ok: false, reason: "live_view_closed" };
    try {
      handle.assertControlActive();
    } catch {
      return { ok: false, reason: "lease_inactive" };
    }
    return tokenStore.verify(rawToken, options.lease.leaseId, options.lease.generation);
  };

  return authorize;
}
/** One input, or the person's return of control, from an interactive viewer. */
async function handlePersonPost(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  options: LiveViewServerOptions,
  handle: NonNullable<ReturnType<typeof getGuardedControlBridge>>,
  isReturn: boolean,
  authorize: () => ReturnType<LiveViewTokenStore["verify"]>,
): Promise<void> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).byteLength;
    if (size > LIVE_INPUT_MAX_BYTES) {
      json(res, 413, { error: "payload_too_large" });
      return;
    }
    chunks.push(chunk as Buffer);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    raw = null;
  }
  const recheck = authorize();
  if (!recheck.ok) {
    deny(res, recheck.reason);
    return;
  }
  if (isReturn) {
    try {
      return json(res, 200, { ok: true, interval: handle.writers.returnControl(recheck.record.tokenId) });
    } catch (error) {
      if (!(error instanceof ActionRefusalError)) throw error;
      return json(res, 409, { error: "return_failed", reason: error.reason });
    }
  }
  const decoded = decodeLiveViewInput(raw);
  if (!decoded.ok) {
    json(res, 400, { error: "bad_request", reason: decoded.reason });
    return;
  }
  const sent = await dispatchHumanInput(options.control, decoded.value, {
    id: recheck.record.tokenId,
    turn: liveInputTurn(raw),
  }).catch((error: unknown) => (error instanceof ActionRefusalError ? error.reason : "input_failed"));
  if (typeof sent === "string")
    return json(res, sent === "unknown_key" ? 400 : 409, { error: "input_failed", reason: sent });
  json(res, 200, { ok: true, turn: sent.turn, humanInteractionSeq: options.onHumanInput?.() ?? 0 });
  return;
}

function createViewerServer(
  options: LiveViewServerOptions,
  handle: NonNullable<ReturnType<typeof getGuardedControlBridge>>,
  tokenStore: LiveViewTokenStore,
  viewers: Set<LiveViewerHandle>,
  isClosed: () => boolean,
  {
    pagePath,
    streamPath,
    framePath,
    inputPath,
    returnPath,
  }: Record<"pagePath" | "streamPath" | "framePath" | "inputPath" | "returnPath", string>,
) {
  const { screencast } = handle;
  const minFrameIntervalMs = options.fps ? Math.round(1000 / options.fps) : 0;
  const authorize = viewerAuthorization(options, handle, tokenStore, isClosed);
  return http.createServer(async (req, res) => {
    const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const path = parsedUrl.pathname;
    if (
      path !== pagePath &&
      path !== streamPath &&
      path !== framePath &&
      path !== inputPath &&
      path !== returnPath
    ) {
      json(res, 404, { error: "not_found" });
      return;
    }
    const isInput = req.method === "POST" && (path === inputPath || path === returnPath);
    if (req.method !== "GET" && !isInput) {
      res.writeHead(405, {
        "content-type": "application/json",
        allow: path === inputPath || path === returnPath ? "POST" : "GET",
      });
      res.end(JSON.stringify({ error: "method_not_allowed" }));
      return;
    }
    if (path === pagePath) {
      const nonce = createLiveViewNonce();
      res.writeHead(200, liveViewPageHeaders(nonce));
      res.end(renderLiveViewPage(nonce));
      return;
    }

    const rawToken = extractRequestToken(req, parsedUrl, !isInput);
    const verified = authorize(rawToken);
    if (!verified.ok) {
      deny(res, verified.reason);
      return;
    }

    if (isInput) {
      if (verified.record.mode !== "interactive") {
        json(res, 403, { error: "forbidden", reason: "live_view_watch_only" });
        return;
      }
      return await handlePersonPost(req, res, options, handle, path === returnPath, () =>
        authorize(rawToken),
      );
    }

    if (path === framePath) {
      leaseUse(options.control).touch();
      const frame = await screencast.frame();
      const recheck = authorize(rawToken);
      if (!recheck.ok) {
        deny(res, recheck.reason);
        return;
      }
      if (!frame) {
        res.writeHead(204);
        res.end();
        return;
      }
      const bytes = Buffer.from(frame.data, "base64");
      res.writeHead(200, {
        "content-type": "image/jpeg",
        "cache-control": "no-store",
        "content-length": String(bytes.byteLength),
      });
      res.end(bytes);
      return;
    }

    if (viewers.size >= MAX_LIVE_VIEWERS) {
      json(res, 429, { error: "too_many_viewers", limit: MAX_LIVE_VIEWERS });
      return;
    }
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      connection: "keep-alive",
      "x-belljar-live-view": verified.record.mode,
    });
    res.write(": connected\n\n");
    let viewer: LiveViewerHandle | undefined;
    const { tokenId, mode } = verified.record;
    // As on a server: an interactive viewer's stream is that person's channel, and losing it leaves their writes held.
    const dropChannel =
      mode === "interactive" ? handle.writers.addChannel(tokenId, () => res.destroy()) : undefined;
    req.on("close", () => {
      viewer?.remove();
      dropChannel?.();
      if (dropChannel) handle.writers.release(tokenId);
    });
    try {
      viewer = await joinLiveView(
        screencast,
        viewers,
        createBoundedHttpSseSink(res),
        Math.max(1, verified.record.expiresAtMs - Date.now()),
        { tokenId: verified.record.tokenId, tokenHash: verified.record.tokenHash, minFrameIntervalMs },
      );
    } catch {
      res.destroy();
      return;
    }
    if (req.destroyed || !authorize(rawToken).ok) viewer.remove();
  });
}
export async function createLiveViewServer(options: LiveViewServerOptions): Promise<LiveViewServer> {
  const handle = getGuardedControlBridge(options.control);
  if (!handle) {
    throw new Error("Live view requires an active CDP session bridge");
  }
  handle.assertControlActive();

  const tokenStore = options.tokenStore ?? new LiveViewTokenStore();
  let closed = false;
  const viewers = new Set<LiveViewerHandle>();

  const pagePath = `/live-view/${options.lease.leaseId}`;
  const streamPath = `${pagePath}/stream`;
  const framePath = `${pagePath}/frame`;
  const inputPath = `${pagePath}/input`;
  const returnPath = `${pagePath}/return`;

  const paths = { pagePath, streamPath, framePath, inputPath, returnPath };
  const server = createViewerServer(options, handle, tokenStore, viewers, () => closed, paths);

  server.on("upgrade", (_req, socket) => {
    socket.write("HTTP/1.1 405 Method Not Allowed\r\nConnection: close\r\n\r\n");
    socket.destroy();
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as net.AddressInfo).port;
  const origin = `http://127.0.0.1:${port}`;

  /** A link a person may drive counts as use until it expires or is revoked, by token id. */
  const reviews = new Map<string, { tokenHash: string; drop: () => void }>();
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  let unsubscribeControlClose: () => void = () => {};

  const closeInternal = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    if (deadlineTimer !== undefined) {
      clearTimeout(deadlineTimer);
      deadlineTimer = undefined;
    }
    unsubscribeControlClose();
    tokenStore.revokeLease(options.lease.leaseId);
    removeLiveViewers(viewers);
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  };

  unsubscribeControlClose = handle.onClose(() => {
    void closeInternal();
  });
  // A review can extend the lease while the viewer is open, so read the deadline again when it comes.
  const armDeadline = () => {
    const leftMs = options.lease.deadlineMs - Date.now();
    if (leftMs <= 0) void closeInternal();
    else deadlineTimer = setTimeout(armDeadline, leftMs);
  };
  armDeadline();

  return {
    leaseId: options.lease.leaseId,
    generation: options.lease.generation,
    port,
    pageUrl: `${origin}${pagePath}`,
    streamUrl: `${origin}${streamPath}`,
    frameUrl: `${origin}${framePath}`,
    inputUrl: `${origin}${inputPath}`,
    get isClosed(): boolean {
      return closed;
    },
    get activeViewers(): number {
      return viewers.size;
    },
    issueToken(ttlMs?: number, mode?: LiveViewMode): LiveViewToken {
      if (closed) {
        throw new Error(`Live view server for lease ${options.lease.leaseId} is closed`);
      }
      handle.assertControlActive();
      const token = tokenStore.issue(options.lease, ttlMs, mode ? { mode } : {});
      const { tokenId, tokenHash, expiresAtMs } = token;
      if (mode === "interactive")
        reviews.set(tokenId, { tokenHash, drop: leaseUse(options.control).hold(expiresAtMs) });
      return token;
    },
    revokeToken(tokenIdOrHash: string): boolean {
      const revoked = tokenStore.revokeToken(options.lease.leaseId, tokenIdOrHash);
      if (revoked) {
        for (const [id, { tokenHash, drop }] of reviews) {
          if (id !== tokenIdOrHash && !safeTokenHashEqual(tokenHash, tokenIdOrHash)) continue;
          drop();
          reviews.delete(id);
        }
        handle.screencast.removeViewersMatching(
          (meta) =>
            meta.tokenId === tokenIdOrHash ||
            (meta.tokenHash !== undefined && safeTokenHashEqual(meta.tokenHash, tokenIdOrHash)),
        );
      }
      return revoked;
    },
    close(): Promise<void> {
      return closeInternal();
    },
  };
}
