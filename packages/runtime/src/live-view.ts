// SPDX-License-Identifier: Apache-2.0

import { randomUUID } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import type net from "node:net";
import {
  BelljarError,
  type BrowserControl,
  decodeLiveViewInput,
  generateScopedTokenSecret,
  type HandoffInputEvent,
  hashScopedToken,
  type LiveViewMode,
  type ReadyLease,
  type ScopedLiveViewToken,
  safeTokenHashEqual,
} from "@belljar/contracts";
import {
  dispatchHumanInput as dispatchEngineHumanInput,
  extractRequestToken,
  getGuardedControlBridge,
  type ScreencastFrame,
  ScreencastSubscriberLimitError,
  type SharedScreencast,
} from "@belljar/engine/internal";

export type LiveViewLeaseRef = Pick<ReadyLease, "leaseId" | "generation" | "principalId" | "deadlineMs">;

export interface StoredLiveViewToken {
  readonly tokenId: string;
  readonly leaseId: string;
  readonly generation: number;
  readonly principalId: string;
  readonly scope: "live_view_read_only";
  readonly mode: LiveViewMode;
  readonly tokenHash: string;
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
  revokedAtMs?: number;
}

export type LiveViewFrameEvent = ScreencastFrame;

/** A minted live-view token; `interactive` tokens may also POST input. */
export type LiveViewToken = ScopedLiveViewToken & { readonly mode: LiveViewMode };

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
    viewer = await screencast.addSink({ write: (chunk) => sink.write(chunk), end }, ttlMs, options);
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

/** Response headers for the viewer page: strict CSP, no framing restriction so it can be embedded. */
import { createLiveViewNonce, liveViewPageHeaders, renderLiveViewPage } from "./live-view-page.ts";

export { createLiveViewNonce, liveViewPageHeaders, renderLiveViewPage } from "./live-view-page.ts";
/** Forwards one human input event to the control's active tab (mutation-gated by the control). */
export async function dispatchHumanInput(control: BrowserControl, event: HandoffInputEvent): Promise<void> {
  const handle = getGuardedControlBridge(control);
  if (!handle) throw new Error("Live input requires an active CDP session bridge");
  handle.assertControlMutation("liveInput");
  const { screencast } = handle;
  await dispatchEngineHumanInput(handle, event, {
    viewportSize: () => ({ width: screencast.width, height: screencast.height }),
  });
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

export class LiveViewTokenStore {
  private readonly tokensByLease = new Map<string, StoredLiveViewToken[]>();

  issue(
    lease: LiveViewLeaseRef,
    ttlMs?: number,
    options: { mode?: LiveViewMode; nowMs?: number } = {},
  ): LiveViewToken {
    const nowMs = options.nowMs ?? Date.now();
    const defaultTtlMs = Math.min(60_000, Math.max(1, lease.deadlineMs - nowMs));
    const effectiveTtl = ttlMs !== undefined ? ttlMs : defaultTtlMs;
    const expiresAtMs = Math.min(lease.deadlineMs, nowMs + effectiveTtl);

    const { token, tokenHash } = generateScopedTokenSecret("live_view");
    const tokenId = randomUUID();

    const stored: StoredLiveViewToken = {
      tokenId,
      leaseId: lease.leaseId,
      generation: lease.generation,
      principalId: lease.principalId,
      scope: "live_view_read_only",
      mode: options.mode ?? "watch",
      tokenHash,
      issuedAtMs: nowMs,
      expiresAtMs,
    };

    const existing = this.tokensByLease.get(lease.leaseId);
    if (existing) {
      existing.push(stored);
    } else {
      this.tokensByLease.set(lease.leaseId, [stored]);
    }

    return {
      ...stored,
      token,
    };
  }

  verify(
    rawToken: string | undefined,
    leaseId: string,
    generation: number,
    nowMs = Date.now(),
  ): { ok: true; record: StoredLiveViewToken } | { ok: false; reason: string } {
    if (!rawToken || rawToken.trim().length === 0) {
      return { ok: false, reason: "missing_live_view_token" };
    }
    const records = this.tokensByLease.get(leaseId);
    if (!records || records.length === 0) {
      return { ok: false, reason: "invalid_live_view_token" };
    }

    const candidateHash = hashScopedToken(rawToken);
    let matched: StoredLiveViewToken | undefined;
    for (const record of records) {
      if (safeTokenHashEqual(record.tokenHash, candidateHash)) {
        matched = record;
        break;
      }
    }
    if (!matched) {
      return { ok: false, reason: "invalid_live_view_token" };
    }
    if (matched.generation !== generation) {
      return { ok: false, reason: "stale_generation" };
    }
    if (matched.revokedAtMs !== undefined) {
      return { ok: false, reason: "token_revoked" };
    }
    if (nowMs > matched.expiresAtMs) {
      return { ok: false, reason: "token_expired" };
    }
    return { ok: true, record: matched };
  }

  revokeToken(leaseId: string, tokenIdOrHash: string, nowMs = Date.now()): boolean {
    const records = this.tokensByLease.get(leaseId);
    if (!records) return false;
    let revoked = false;
    for (const record of records) {
      if (record.tokenId === tokenIdOrHash || safeTokenHashEqual(record.tokenHash, tokenIdOrHash)) {
        if (record.revokedAtMs === undefined) {
          record.revokedAtMs = nowMs;
        }
        revoked = true;
      }
    }
    return revoked;
  }

  revokeLease(leaseId: string, nowMs = Date.now()): void {
    const records = this.tokensByLease.get(leaseId);
    if (!records) return;
    for (const record of records) {
      if (record.revokedAtMs === undefined) {
        record.revokedAtMs = nowMs;
      }
    }
  }

  listMetadata(leaseId: string): readonly StoredLiveViewToken[] {
    return (this.tokensByLease.get(leaseId) ?? []).map((r) => ({ ...r }));
  }
}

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
  }: Record<"pagePath" | "streamPath" | "framePath" | "inputPath", string>,
) {
  const { screencast } = handle;
  const minFrameIntervalMs = options.fps ? Math.round(1000 / options.fps) : 0;
  const json = (res: http.ServerResponse, status: number, body: unknown): void => {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(body));
  };
  const deny = (res: http.ServerResponse, reason: string): void =>
    json(res, 401, { error: "unauthorized", reason });
  const authorize = viewerAuthorization(options, handle, tokenStore, isClosed);
  return http.createServer(async (req, res) => {
    const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const path = parsedUrl.pathname;
    if (path !== pagePath && path !== streamPath && path !== framePath && path !== inputPath) {
      json(res, 404, { error: "not_found" });
      return;
    }
    const isInput = req.method === "POST" && path === inputPath;
    if (req.method !== "GET" && !isInput) {
      res.writeHead(405, { "content-type": "application/json", allow: path === inputPath ? "POST" : "GET" });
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
      const decoded = decodeLiveViewInput(raw);
      if (!decoded.ok) {
        json(res, 400, { error: "bad_request", reason: decoded.reason });
        return;
      }
      const recheck = authorize(rawToken);
      if (!recheck.ok) {
        deny(res, recheck.reason);
        return;
      }
      try {
        await dispatchHumanInput(options.control, decoded.value);
      } catch {
        json(res, 409, { error: "input_failed" });
        return;
      }
      json(res, 200, { ok: true, humanInteractionSeq: options.onHumanInput?.() ?? 0 });
      return;
    }

    if (path === framePath) {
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
    req.on("close", () => viewer?.remove());
    try {
      viewer = await joinLiveView(
        screencast,
        viewers,
        {
          write: (chunk) => {
            if (res.writableEnded || res.destroyed) throw new Error("viewer_closed");
            res.write(chunk);
          },
          end: () => {
            if (!res.writableEnded) res.end();
            res.destroy();
          },
        },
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

  const paths = { pagePath, streamPath, framePath, inputPath };
  const server = createViewerServer(options, handle, tokenStore, viewers, () => closed, paths);

  server.on("upgrade", (_req, socket) => {
    socket.write("HTTP/1.1 405 Method Not Allowed\r\nConnection: close\r\n\r\n");
    socket.destroy();
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as net.AddressInfo).port;
  const origin = `http://127.0.0.1:${port}`;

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
  deadlineTimer = setTimeout(
    () => {
      void closeInternal();
    },
    Math.max(1, options.lease.deadlineMs - Date.now()),
  );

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
      return tokenStore.issue(options.lease, ttlMs, mode ? { mode } : {});
    },
    revokeToken(tokenIdOrHash: string): boolean {
      const revoked = tokenStore.revokeToken(options.lease.leaseId, tokenIdOrHash);
      if (revoked) {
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
