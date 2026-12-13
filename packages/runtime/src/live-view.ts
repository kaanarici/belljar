// SPDX-License-Identifier: Apache-2.0

import { randomBytes, randomUUID } from "node:crypto";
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
export function liveViewPageHeaders(nonce: string): Record<string, string> {
  return {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; img-src data:; connect-src 'self'; base-uri 'none'; form-action 'none'`,
  };
}

export function createLiveViewNonce(): string {
  return randomBytes(16).toString("base64");
}

/**
 * Self-contained viewer: reads the token from the URL fragment (never sent to servers), streams
 * `<page>/stream` frames, and forwards pointer/keyboard input to `<page>/input` when the stream's
 * `x-belljar-live-view` header says `interactive` (the server enforces the mode either way).
 */
export function renderLiveViewPage(nonce: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Live view</title>
<style nonce="${nonce}">html,body{margin:0;height:100%;background:#111;color:#ccc;font:13px system-ui,sans-serif}body{display:flex;flex-direction:column;overflow:hidden}#bar{display:none;align-items:center;gap:6px;padding:6px 10px;background:#1a1a1a;border-bottom:1px solid #2b2b2b;flex-shrink:0}body[data-mode=interactive][data-controls=on] #bar{display:flex}#bar button{background:#262626;color:#e5e5e5;border:1px solid #3a3a3a;border-radius:5px;padding:3px 9px;font:12px system-ui,sans-serif;cursor:pointer}#bar button:hover{background:#333}#bar .sp{flex:1}#stage{flex:1;min-height:0;display:grid;place-items:center;position:relative}img{display:block;max-width:100%;max-height:100%;outline:none}body[data-mode=interactive] img{cursor:pointer}#s{position:fixed;top:8px;left:8px;font-size:12px;color:#aaa}body[data-mode=interactive][data-controls=on] #s{position:static;margin-left:6px}</style></head>
<body data-controls="on"><div id="bar"><button id="bk" type="button" title="Back">&#8592;</button><button id="fw" type="button" title="Forward">&#8594;</button><button id="rl" type="button" title="Reload">&#8635;</button><span class="sp"></span><span id="s" role="status">Connecting…</span></div><div id="stage"><img id="v" alt="Live browser view" tabindex="0"></div>
<script nonce="${nonce}">
const token = new URLSearchParams(location.hash.slice(1)).get("token") || "";
const q = new URLSearchParams(location.search);
if (q.get("controls") === "0") document.body.dataset.controls = "off";
history.replaceState(null, "", location.pathname + location.search);
const base = location.pathname.replace(/\\/$/, ""), img = document.getElementById("v"), st = document.getElementById("s");
const auth = { authorization: "Bearer " + token };
let mode = "watch", w = 1, h = 1;
const send = (e) => mode === "interactive" && fetch(base + "/input", { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify(e) }).catch(() => {});
const at = (ev) => { const r = img.getBoundingClientRect(); return { x: Math.round((ev.clientX - r.left) * w / r.width), y: Math.round((ev.clientY - r.top) * h / r.height) }; };
document.getElementById("bk").addEventListener("click", () => send({ type: "navigate", action: "back" }));
document.getElementById("fw").addEventListener("click", () => send({ type: "navigate", action: "forward" }));
document.getElementById("rl").addEventListener("click", () => send({ type: "navigate", action: "reload" }));
img.addEventListener("click", (ev) => { img.focus(); send({ type: "click", ...at(ev) }); });
img.addEventListener("wheel", (ev) => { if (mode !== "interactive") return; ev.preventDefault(); send({ type: "scroll", ...at(ev), deltaX: ev.deltaX, deltaY: ev.deltaY }); }, { passive: false });
addEventListener("paste", (ev) => { if (mode !== "interactive") return; const t = ev.clipboardData?.getData("text/plain"); if (t && t.length <= 4096) { ev.preventDefault(); send({ type: "type", text: t }); } });
addEventListener("message", (ev) => { if (mode !== "interactive" || ev.source !== parent || ev.source === window || ev.origin !== location.origin || !ev.data || ev.data.type !== "belljar:paste") return; const t = ev.data.text; if (typeof t === "string" && t.length > 0 && t.length <= 4096) send({ type: "type", text: t }); });
addEventListener("keydown", (ev) => { if (mode !== "interactive" || ev.metaKey || ev.ctrlKey) return; ev.preventDefault(); send(ev.key.length === 1 ? { type: "type", text: ev.key } : { type: "key", key: ev.key }); });
(async () => {
  const res = await fetch(base + "/stream", { headers: auth, cache: "no-store" });
  if (!res.ok || !res.body) { st.textContent = "Live view unavailable (" + res.status + ")"; return; }
  mode = res.headers.get("x-belljar-live-view") === "interactive" ? "interactive" : "watch";
  document.body.dataset.mode = mode;
  if (mode === "watch" || document.body.dataset.controls === "off") document.getElementById("stage").appendChild(st);
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += value;
    for (let i = buf.indexOf("\\n\\n"); i >= 0; i = buf.indexOf("\\n\\n")) {
      const block = buf.slice(0, i); buf = buf.slice(i + 2);
      const ev = /^event: (.+)$/m.exec(block)?.[1], data = /^data: (.+)$/m.exec(block)?.[1];
      if (!data) continue;
      const msg = JSON.parse(data);
      if (ev === "frame") { w = msg.width; h = msg.height; img.src = "data:image/jpeg;base64," + msg.data; st.textContent = mode === "interactive" ? "Interactive" : ""; }
    }
  }
  st.textContent = "Live view ended";
})().catch(() => { st.textContent = "Live view disconnected"; });
</script></body></html>`;
}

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

export async function createLiveViewServer(options: LiveViewServerOptions): Promise<LiveViewServer> {
  const handle = getGuardedControlBridge(options.control);
  if (!handle) {
    throw new Error("Live view requires an active CDP session bridge");
  }
  handle.assertControlActive();

  const tokenStore = options.tokenStore ?? new LiveViewTokenStore();
  const minFrameIntervalMs = options.fps ? Math.round(1000 / options.fps) : 0;
  let closed = false;
  const { screencast } = handle;
  const viewers = new Set<LiveViewerHandle>();

  const pagePath = `/live-view/${options.lease.leaseId}`;
  const streamPath = `${pagePath}/stream`;
  const framePath = `${pagePath}/frame`;
  const inputPath = `${pagePath}/input`;

  const json = (res: http.ServerResponse, status: number, body: unknown): void => {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(body));
  };
  const deny = (res: http.ServerResponse, reason: string): void =>
    json(res, 401, { error: "unauthorized", reason });
  // Re-checked after every await: lease, generation, revocation, and expiry can change mid-request.
  const authorize = (rawToken: string | undefined): ReturnType<LiveViewTokenStore["verify"]> => {
    if (closed) return { ok: false, reason: "live_view_closed" };
    try {
      handle.assertControlActive();
    } catch {
      return { ok: false, reason: "lease_inactive" };
    }
    return tokenStore.verify(rawToken, options.lease.leaseId, options.lease.generation);
  };

  const server = http.createServer(async (req, res) => {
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
        screencast.removeViewersMatching(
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
