import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import http from "node:http";
import type net from "node:net";
import {
  attachSnapshotHelpers,
  type BrowserControl,
  type EncryptedProfileMetadata,
  generateScopedTokenSecret,
  type HandoffEndpointStatus,
  type HandoffInputEvent,
  type HandoffReason,
  type HandoffResolution,
  type HandoffStatusSnapshot,
  hashScopedToken,
  type PageSnapshot,
  type SnapshotNode,
  type SnapshotOptions,
  safeTokenHashEqual,
} from "@belljar/contracts";
import { CDP_MODIFIER_SHIFT, redactUrl, resolveKeyDescriptor } from "@belljar/engine";
import {
  extractRequestToken,
  getGuardedControlBridge,
  type RawSnapshotResult,
  ScreencastHub,
} from "@belljar/engine/internal";

const HANDOFF_UI_TEMPLATE = readFileSync(new URL("./handoff-ui.html", import.meta.url), "utf8");
const HANDOFF_UI_CSP =
  "default-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'";
const NO_STORE_HEADERS = { "cache-control": "no-store", "referrer-policy": "no-referrer" };

const DEFAULT_HANDOFF_TTL_MS = 5 * 60_000;
const MAX_JSON_BODY_BYTES = 64 * 1024;
const MAX_COORD = 16_384;
const MAX_SCROLL_DELTA = 16_384;
const MAX_TEXT_LENGTH = 4_096;
const MAX_KEY_LENGTH = 64;
const MAX_SNAPSHOT_LIMIT = 2_000;

export interface HandoffPageSnapshot extends PageSnapshot {
  handoffId: string;
  leaseId: string;
  redactedUrl: string;
}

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
  quality?: number;
  maxWidth?: number;
  maxHeight?: number;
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

type Failure = { ok: false; status: number; reason: string };
type Outcome = { ok: true } | Failure;
type ProfileOutcome = Pick<HandoffResolution, "profileSaved" | "profileMetadata">;

const OK = { ok: true } as const;

function isCrossOriginBrowserMutation(req: http.IncomingMessage, serverOrigin: string): boolean {
  const header = (name: string): string | undefined => {
    const value = req.headers[name];
    return typeof value === "string" ? value.trim().toLowerCase() : undefined;
  };
  const origin = header("origin");
  const secFetchSite = header("sec-fetch-site");
  return (
    (origin !== undefined && origin !== serverOrigin) ||
    (secFetchSite !== undefined && secFetchSite !== "same-origin" && secFetchSite !== "none")
  );
}

function writeJson(
  res: http.ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  if (res.writableEnded || res.destroyed) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    ...NO_STORE_HEADERS,
    ...extraHeaders,
  });
  res.end(payload);
}

function errorReason(error: unknown): string {
  return redactUrl(error instanceof Error ? error.message : String(error));
}

async function readJsonObjectBody(
  req: http.IncomingMessage,
  allowEmpty: boolean,
): Promise<{ ok: true; value: Record<string, unknown> } | Failure> {
  const rawResult = await new Promise<{ ok: true; text: string } | Failure>((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const finish = (result: { ok: true; text: string } | Failure) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    req.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      total += buf.byteLength;
      if (total > MAX_JSON_BODY_BYTES) {
        finish({ ok: false, status: 413, reason: "payload_too_large" });
        return;
      }
      chunks.push(buf);
    });
    req.on("end", () => finish({ ok: true, text: Buffer.concat(chunks).toString("utf8") }));
    req.on("error", () => finish({ ok: false, status: 400, reason: "request_body_error" }));
    req.on("aborted", () => finish({ ok: false, status: 400, reason: "request_aborted" }));
  });

  if (!rawResult.ok) return rawResult;
  if (rawResult.text.trim().length === 0) {
    return allowEmpty ? { ok: true, value: {} } : { ok: false, status: 400, reason: "empty_json_body" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawResult.text);
  } catch {
    return { ok: false, status: 400, reason: "invalid_json" };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, status: 400, reason: "expected_json_object" };
  }
  return { ok: true, value: parsed as Record<string, unknown> };
}

function isValidCoord(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= MAX_COORD;
}

function isValidScrollDelta(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= MAX_SCROLL_DELTA;
}

function validateInputEvent(
  body: Record<string, unknown>,
  defaultX: number,
  defaultY: number,
): { ok: true; event: HandoffInputEvent } | { ok: false; reason: string } {
  const type = body.type;
  if (typeof type !== "string") return { ok: false, reason: "missing_input_type" };

  if (type === "click") {
    if (!isValidCoord(body.x) || !isValidCoord(body.y)) {
      return { ok: false, reason: "invalid_click_coordinates" };
    }
    const button = body.button === undefined ? "left" : body.button;
    if (button !== "left" && button !== "right" && button !== "middle") {
      return { ok: false, reason: "invalid_mouse_button" };
    }
    const clickCount = body.clickCount === undefined ? 1 : body.clickCount;
    if (typeof clickCount !== "number" || !Number.isInteger(clickCount) || clickCount < 1 || clickCount > 3) {
      return { ok: false, reason: "invalid_click_count" };
    }
    const event = { type, x: Math.round(body.x), y: Math.round(body.y), button, clickCount } as const;
    return { ok: true, event };
  }

  if (type === "move") {
    if (!isValidCoord(body.x) || !isValidCoord(body.y)) {
      return { ok: false, reason: "invalid_move_coordinates" };
    }
    return { ok: true, event: { type, x: Math.round(body.x), y: Math.round(body.y) } };
  }

  if (type === "scroll") {
    if (!isValidScrollDelta(body.deltaY)) return { ok: false, reason: "invalid_scroll_deltaY" };
    const deltaX = body.deltaX === undefined ? 0 : body.deltaX;
    if (!isValidScrollDelta(deltaX)) return { ok: false, reason: "invalid_scroll_deltaX" };
    const x = body.x === undefined ? defaultX : body.x;
    const y = body.y === undefined ? defaultY : body.y;
    if (!isValidCoord(x) || !isValidCoord(y)) return { ok: false, reason: "invalid_scroll_coordinates" };
    const event = { type, x: Math.round(x), y: Math.round(y), deltaX, deltaY: body.deltaY } as const;
    return { ok: true, event };
  }

  if (type === "type") {
    if (typeof body.text !== "string" || body.text.length === 0 || body.text.length > MAX_TEXT_LENGTH) {
      return { ok: false, reason: "invalid_type_text" };
    }
    return { ok: true, event: { type, text: body.text } };
  }

  if (type === "key") {
    if (typeof body.key !== "string" || body.key.length === 0 || body.key.length > MAX_KEY_LENGTH) {
      return { ok: false, reason: "invalid_key" };
    }
    return { ok: true, event: { type, key: body.key } };
  }

  if (type === "navigate") {
    if (body.action !== "back" && body.action !== "forward" && body.action !== "reload") {
      return { ok: false, reason: "invalid_navigate_action" };
    }
    return { ok: true, event: { type, action: body.action } };
  }

  return { ok: false, reason: "unsupported_input_type" };
}

function redactSnapshotHref(rawHref: string): string {
  if (rawHref.startsWith("http://") || rawHref.startsWith("https://") || rawHref.startsWith("/")) {
    return redactUrl(rawHref);
  }
  if (rawHref.startsWith("?")) return redactUrl(`/${rawHref}`).slice(1);
  if (rawHref.startsWith("#")) return "#REDACTED";
  return rawHref;
}

function parseSnapshotQuery(
  searchParams: URLSearchParams,
): { ok: true; options: SnapshotOptions } | { ok: false; reason: string } {
  const options: SnapshotOptions = {};
  for (const key of ["maxNodes", "maxTextLength"] as const) {
    const raw = searchParams.get(key);
    if (raw === null) continue;
    const value = /^\d+$/.test(raw) ? Number.parseInt(raw, 10) : 0;
    if (value < 1 || value > MAX_SNAPSHOT_LIMIT) return { ok: false, reason: `invalid_${key}` };
    options[key] = value;
  }
  const includeText = searchParams.get("includeText");
  if (includeText !== null) {
    if (!["true", "1", "false", "0"].includes(includeText))
      return { ok: false, reason: "invalid_includeText" };
    options.includeText = includeText === "true" || includeText === "1";
  }
  return { ok: true, options };
}

function sanitizeHandoffSnapshot(
  raw: RawSnapshotResult,
  meta: { handoffId: string; leaseId: string; snapshotId: number; snapshotMs: number; capturedAtMs: number },
): HandoffPageSnapshot {
  const redactedUrl = redactUrl(raw.url);
  const hrefReplacements = new Map<string, string>();
  const nodes: Record<string, SnapshotNode> = {};
  for (const [ref, node] of Object.entries(raw.nodes)) {
    if (!node.href) {
      nodes[ref] = node;
      continue;
    }
    const safeHref = redactSnapshotHref(node.href);
    if (safeHref !== node.href) hrefReplacements.set(node.href, safeHref);
    nodes[ref] = { ...node, href: safeHref };
  }

  const tree = raw.lines
    .map((line, index) => {
      if (index === 0) return `page "${raw.title}" (${redactedUrl})`;
      let next = line;
      for (const [origHref, safeHref] of hrefReplacements) {
        next = next.replaceAll(`href=${origHref}`, `href=${safeHref}`);
      }
      return next;
    })
    .join("\n");

  return attachSnapshotHelpers({
    handoffId: meta.handoffId,
    leaseId: meta.leaseId,
    snapshotId: meta.snapshotId,
    url: redactedUrl,
    redactedUrl,
    title: raw.title,
    tree,
    nodes,
    nodeCount: raw.nodeCount,
    interactiveCount: raw.interactiveCount,
    diffMode: "full",
    estimatedTokens: tree ? Math.ceil(tree.length / 4) : 0,
    savedTokens: 0,
    webMcpTools: [],
    snapshotMs: meta.snapshotMs,
    capturedAtMs: meta.capturedAtMs,
  });
}

export async function createHandoffServer(options: HandoffServerOptions): Promise<HandoffServer> {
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

  let status: HandoffEndpointStatus = "paused";
  let tokenRevoked = false;
  let resolving = false;
  let closed = false;
  let snapshotSeq = 0;
  let humanInteractionSeq = 0;
  let viewportWidth = maxWidth;
  let viewportHeight = maxHeight;
  let lastRedactedUrl = "about:blank";
  const pendingInputs = new Set<Promise<void>>();
  let serverOrigin = "";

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

  const readRedactedPageUrl = async (): Promise<string> => {
    try {
      const meta = await handle.runReadOnlyProbe<{ url: string; title: string }>({ kind: "page_location" });
      if (meta?.url) {
        lastRedactedUrl = redactUrl(meta.url);
        return lastRedactedUrl;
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
      if (tree.frameTree?.frame?.url) lastRedactedUrl = redactUrl(tree.frameTree.frame.url);
    } catch {
      // keep cached redacted URL
    }
    return lastRedactedUrl;
  };

  const refreshViewportMetrics = async (): Promise<void> => {
    try {
      const metrics = await handle.dispatchGuardedCdp<{
        cssLayoutViewport?: { clientWidth?: number; clientHeight?: number };
        layoutViewport?: { clientWidth?: number; clientHeight?: number };
      }>("Page.getLayoutMetrics", undefined, session());
      const vp = metrics.cssLayoutViewport ?? metrics.layoutViewport;
      if (typeof vp?.clientWidth === "number" && vp.clientWidth > 0)
        viewportWidth = Math.round(vp.clientWidth);
      if (typeof vp?.clientHeight === "number" && vp.clientHeight > 0) {
        viewportHeight = Math.round(vp.clientHeight);
      }
    } catch {
      // keep default dimensions
    }
  };

  await Promise.all([readRedactedPageUrl(), refreshViewportMetrics()]);

  const isLeaseActive = (): boolean => {
    try {
      handle.assertControlActive();
      return true;
    } catch {
      return false;
    }
  };

  const verifyAuth = (rawToken: string | undefined): { ok: true } | { ok: false; reason: string } => {
    if (closed) return { ok: false, reason: "handoff_closed" };
    if (tokenRevoked) return { ok: false, reason: "token_revoked" };
    if (Date.now() > expiresAtMs) return { ok: false, reason: "token_expired" };
    if (!isLeaseActive()) return { ok: false, reason: "lease_inactive" };
    if (!rawToken || rawToken.trim().length === 0) return { ok: false, reason: "missing_handoff_token" };
    if (!safeTokenHashEqual(tokenHash, hashScopedToken(rawToken))) {
      return { ok: false, reason: "invalid_handoff_token" };
    }
    return OK;
  };

  const hub = new ScreencastHub({
    handle,
    quality: Math.min(100, Math.max(10, options.quality ?? 70)),
    maxWidth,
    maxHeight,
    everyNthFrame: Math.max(1, options.everyNthFrame ?? 1),
    initialWidth: viewportWidth,
    initialHeight: viewportHeight,
    canBroadcast: () =>
      !closed && !tokenRevoked && status === "paused" && Date.now() <= expiresAtMs && isLeaseActive(),
    onViewportResize: (width, height) => {
      viewportWidth = width;
      viewportHeight = height;
    },
    onInactive: () => {
      void expireAndClose();
    },
  });
  await hub.start();

  const dispatchInput = async (rawToken: string, event: HandoffInputEvent): Promise<Outcome> => {
    const assertStillAllowed = (): Outcome => {
      const auth = verifyAuth(rawToken);
      if (!auth.ok) return { ok: false, status: 401, reason: auth.reason };
      return status === "paused" ? OK : { ok: false, status: 409, reason: "handoff_not_paused" };
    };
    const sessionOpts = session();
    // Re-check auth and pause state before every CDP call so a revoke mid-gesture stops it.
    const send = async (...calls: Array<[method: string, params: Record<string, unknown>]>) => {
      for (const [method, params] of calls) {
        const check = assertStillAllowed();
        if (!check.ok) return check;
        await handle.dispatchGuardedCdp(method, params, sessionOpts);
      }
      return OK;
    };
    const mouse = "Input.dispatchMouseEvent";

    switch (event.type) {
      case "click": {
        const { x, y } = event;
        const button = event.button ?? "left";
        const clickCount = event.clickCount ?? 1;
        const buttons = button === "left" ? 1 : button === "right" ? 2 : 4;
        return send(
          [mouse, { type: "mouseMoved", x, y, buttons: 0 }],
          [mouse, { type: "mousePressed", x, y, button, buttons, clickCount }],
          [mouse, { type: "mouseReleased", x, y, button, buttons: 0, clickCount }],
        );
      }
      case "move":
        return send([mouse, { type: "mouseMoved", x: event.x, y: event.y, buttons: 0 }]);
      case "scroll":
        return send([
          mouse,
          {
            type: "mouseWheel",
            x: event.x ?? Math.round(viewportWidth / 2),
            y: event.y ?? Math.round(viewportHeight / 2),
            deltaX: event.deltaX ?? 0,
            deltaY: event.deltaY,
          },
        ]);
      case "type":
        return send(["Input.insertText", { text: event.text }]);
      case "navigate": {
        if (event.action === "reload") return send(["Page.reload", {}]);
        const check = assertStillAllowed();
        if (!check.ok) return check;
        const history = await handle.dispatchGuardedCdp<{
          currentIndex?: number;
          entries?: Array<{ id?: number }>;
        }>("Page.getNavigationHistory", {}, sessionOpts);
        const idx = typeof history.currentIndex === "number" ? history.currentIndex : -1;
        const entries = Array.isArray(history.entries) ? history.entries : [];
        const target = entries[event.action === "back" ? idx - 1 : idx + 1];
        if (typeof target?.id !== "number") return OK;
        return send(["Page.navigateToHistoryEntry", { entryId: target.id }]);
      }
    }

    const desc = resolveKeyDescriptor(event.key);
    if (desc.insertTextOnly && desc.text) return send(["Input.insertText", { text: desc.text }]);
    const key = { key: desc.key, code: desc.code, windowsVirtualKeyCode: desc.keyCode };
    const modifiers = desc.shift ? CDP_MODIFIER_SHIFT : 0;
    return send(
      [
        "Input.dispatchKeyEvent",
        {
          type: desc.text ? "keyDown" : "rawKeyDown",
          ...key,
          modifiers,
          ...(desc.text ? { text: desc.text, unmodifiedText: desc.unmodifiedText ?? desc.text } : {}),
        },
      ],
      ["Input.dispatchKeyEvent", { type: "keyUp", ...key, modifiers }],
    );
  };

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

  const server = http.createServer(async (req, res) => {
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
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        ...NO_STORE_HEADERS,
        "x-frame-options": "DENY",
        "content-security-policy": HANDOFF_UI_CSP,
      });
      res.end(HANDOFF_UI_TEMPLATE);
    };

    if (isMutationPath && method === "POST" && isCrossOriginBrowserMutation(req, serverOrigin)) {
      emitAudit({ type: "http_rejected", path: safePath, reason: "cross_origin_mutation_blocked" });
      return fail(403, "forbidden", "cross_origin_mutation_blocked");
    }

    if (pathname === viewPath) {
      if (method !== "GET") return rejectMethod("GET");
      if (closed || tokenRevoked || Date.now() > expiresAtMs || !isLeaseActive()) {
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
      const blocked = status !== "paused" || resolving;
      if (blocked) fail(409, "conflict", "handoff_not_paused");
      return blocked;
    };

    if (pathname === basePath) return serveUi(basePath);

    if (pathname === statusPath) {
      const redactedUrl = await readRedactedPageUrl();
      if (!reauth()) return;
      const snapshot: HandoffStatusSnapshot = {
        handoffId,
        leaseId,
        status,
        reason,
        redactedUrl,
        expiresAtMs,
        humanInteractionSeq,
        viewport: { width: viewportWidth, height: viewportHeight },
        profileSaveAvailable,
      };
      return writeJson(res, 200, snapshot);
    }

    if (pathname === framePath) {
      if (!hub.latestFrame || parsedUrl.searchParams.get("fresh") === "1") {
        await hub.captureOnDemand();
        if (!reauth()) return;
      }
      const frame = hub.latestFrame;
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
        snapshotSeq += 1;
        const snapshot = sanitizeHandoffSnapshot(raw, {
          handoffId,
          leaseId,
          snapshotId: snapshotSeq,
          snapshotMs,
          capturedAtMs,
        });
        lastRedactedUrl = snapshot.redactedUrl;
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
      const viewer = hub.addViewer(req, res, Math.max(1, expiresAtMs - Date.now()));
      emitAudit({ type: "stream_connected", path: streamPath });
      if (!hub.latestFrame) {
        void hub.captureOnDemand().then((frame) => {
          if (!frame || !viewer.isActive()) return;
          if (!verifyAuth(rawToken).ok || status !== "paused") {
            viewer.remove();
            return;
          }
          hub.broadcastFrame(frame);
        });
      }
      return;
    }

    if (pathname === inputPath) {
      if (notPaused()) return;
      const parsedBody = await readJsonObjectBody(req, false);
      if (!reauth() || notPaused()) return;
      if (!parsedBody.ok) return fail(parsedBody.status, "invalid_request", parsedBody.reason);
      const validated = validateInputEvent(
        parsedBody.value,
        Math.round(viewportWidth / 2),
        Math.round(viewportHeight / 2),
      );
      if (!validated.ok) return fail(400, "invalid_request", validated.reason);
      if (!rawToken) return fail(401, "unauthorized", "missing_token");
      let resolveTracked!: () => void;
      const trackedInput = new Promise<void>((resolve) => {
        resolveTracked = resolve;
      });
      pendingInputs.add(trackedInput);
      try {
        const dispatched = await dispatchInput(rawToken, validated.event);
        if (!dispatched.ok) {
          const error = dispatched.status === 401 ? "unauthorized" : "conflict";
          return fail(dispatched.status, error, dispatched.reason);
        }
        if (!reauth()) return;
        humanInteractionSeq += 1;
        const currentSeq = humanInteractionSeq;
        try {
          options.onHumanInput?.(currentSeq, validated.event);
        } catch {
          // ignore human input hook errors
        }
        emitAudit({ type: "input_dispatched", path: inputPath, inputType: validated.event.type });
        writeJson(res, 200, { ok: true, type: validated.event.type, humanInteractionSeq: currentSeq });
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
      resolving = true;
      if (pendingInputs.size > 0) await Promise.allSettled([...pendingInputs]);
      const reauthOrRelease = (): boolean => {
        if (reauth()) return true;
        resolving = false;
        return false;
      };

      let profile: ProfileOutcome = { profileSaved: false };
      if (resuming) {
        if (!reauthOrRelease()) return;
        const saveProfile = typeof requestedSave === "boolean" ? requestedSave : profileSaveAvailable;
        let result: HandoffResumeResult | undefined;
        try {
          if (options.onResume) result = await options.onResume({ saveProfile, humanInteractionSeq });
        } catch (error) {
          resolving = false;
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
      status = next;
      tokenRevoked = true;
      resolving = false;
      await hub.stop();
      if (!resuming && options.onCancel) {
        try {
          await options.onCancel({ humanInteractionSeq });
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
  });

  server.on("upgrade", (_req, socket) => {
    socket.write("HTTP/1.1 405 Method Not Allowed\r\nConnection: close\r\n\r\n");
    socket.destroy();
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as net.AddressInfo).port;
  const origin = `http://127.0.0.1:${port}`;
  serverOrigin = origin.toLowerCase();

  let ttlTimer: ReturnType<typeof setTimeout> | undefined;
  let unsubscribeControlClose: () => void = () => {};

  const closeInternal = async (markExpired: boolean): Promise<void> => {
    if (closed) return;
    closed = true;
    tokenRevoked = true;
    clearTimeout(ttlTimer);
    ttlTimer = undefined;
    unsubscribeControlClose();
    if (status === "paused") {
      status = "expired";
      if (markExpired) {
        emitAudit({ type: "expired", path: basePath });
        try {
          if (options.onExpire) await options.onExpire();
        } catch {
          // ignore
        }
      }
      resolveOutcome(buildResolution("expired", lastRedactedUrl));
    }
    await hub.stop();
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
      return status;
    },
    get isClosed(): boolean {
      return closed;
    },
    get activeViewers(): number {
      return hub.activeViewers;
    },
    get humanInteractionSeq(): number {
      return humanInteractionSeq;
    },
    waitForResolution(): Promise<HandoffResolution> {
      return resolutionPromise;
    },
    close(): Promise<void> {
      return closeInternal(false);
    },
  };
}
