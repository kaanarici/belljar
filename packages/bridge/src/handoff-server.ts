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

const DEFAULT_HANDOFF_TTL_MS = 5 * 60_000;
const MAX_JSON_BODY_BYTES = 64 * 1024;
const MAX_COORD = 16_384;
const MAX_SCROLL_DELTA = 16_384;
const MAX_TEXT_LENGTH = 4_096;
const MAX_KEY_LENGTH = 64;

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

function isCrossOriginBrowserMutation(req: http.IncomingMessage, serverOrigin: string): boolean {
  const originHeader =
    typeof req.headers.origin === "string" ? req.headers.origin.trim().toLowerCase() : undefined;
  if (originHeader !== undefined && originHeader !== serverOrigin) {
    return true;
  }
  const secFetchSite =
    typeof req.headers["sec-fetch-site"] === "string"
      ? req.headers["sec-fetch-site"].trim().toLowerCase()
      : undefined;
  if (secFetchSite !== undefined && secFetchSite !== "same-origin" && secFetchSite !== "none") {
    return true;
  }
  return false;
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
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    ...extraHeaders,
  });
  res.end(payload);
}

type JsonObjectParseResult =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; status: number; reason: string };

async function readJsonObjectBody(
  req: http.IncomingMessage,
  allowEmpty: boolean,
): Promise<JsonObjectParseResult> {
  const rawResult = await new Promise<
    { ok: true; text: string } | { ok: false; status: number; reason: string }
  >((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const finish = (result: { ok: true; text: string } | { ok: false; status: number; reason: string }) => {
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

    req.on("end", () => {
      finish({ ok: true, text: Buffer.concat(chunks).toString("utf8") });
    });

    req.on("error", () => {
      finish({ ok: false, status: 400, reason: "request_body_error" });
    });

    req.on("aborted", () => {
      finish({ ok: false, status: 400, reason: "request_aborted" });
    });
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
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= -MAX_SCROLL_DELTA &&
    value <= MAX_SCROLL_DELTA
  );
}

function validateInputEvent(
  body: Record<string, unknown>,
  defaultX: number,
  defaultY: number,
): { ok: true; event: HandoffInputEvent } | { ok: false; reason: string } {
  const type = body.type;
  if (typeof type !== "string") {
    return { ok: false, reason: "missing_input_type" };
  }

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
    return {
      ok: true,
      event: {
        type: "click",
        x: Math.round(body.x),
        y: Math.round(body.y),
        button,
        clickCount,
      },
    };
  }

  if (type === "move") {
    if (!isValidCoord(body.x) || !isValidCoord(body.y)) {
      return { ok: false, reason: "invalid_move_coordinates" };
    }
    return {
      ok: true,
      event: {
        type: "move",
        x: Math.round(body.x),
        y: Math.round(body.y),
      },
    };
  }

  if (type === "scroll") {
    if (!isValidScrollDelta(body.deltaY)) {
      return { ok: false, reason: "invalid_scroll_deltaY" };
    }
    const deltaX = body.deltaX === undefined ? 0 : body.deltaX;
    if (!isValidScrollDelta(deltaX)) {
      return { ok: false, reason: "invalid_scroll_deltaX" };
    }
    const x = body.x === undefined ? defaultX : body.x;
    const y = body.y === undefined ? defaultY : body.y;
    if (!isValidCoord(x) || !isValidCoord(y)) {
      return { ok: false, reason: "invalid_scroll_coordinates" };
    }
    return {
      ok: true,
      event: {
        type: "scroll",
        x: Math.round(x),
        y: Math.round(y),
        deltaX,
        deltaY: body.deltaY,
      },
    };
  }

  if (type === "type") {
    if (typeof body.text !== "string" || body.text.length === 0 || body.text.length > MAX_TEXT_LENGTH) {
      return { ok: false, reason: "invalid_type_text" };
    }
    return { ok: true, event: { type: "type", text: body.text } };
  }

  if (type === "key") {
    if (typeof body.key !== "string" || body.key.length === 0 || body.key.length > MAX_KEY_LENGTH) {
      return { ok: false, reason: "invalid_key" };
    }
    return { ok: true, event: { type: "key", key: body.key } };
  }

  if (type === "navigate") {
    if (body.action !== "back" && body.action !== "forward" && body.action !== "reload") {
      return { ok: false, reason: "invalid_navigate_action" };
    }
    return { ok: true, event: { type: "navigate", action: body.action } };
  }

  return { ok: false, reason: "unsupported_input_type" };
}

function redactSnapshotHref(rawHref: string): string {
  if (rawHref.startsWith("http://") || rawHref.startsWith("https://") || rawHref.startsWith("/")) {
    return redactUrl(rawHref);
  }
  if (rawHref.startsWith("?")) {
    return redactUrl(`/${rawHref}`).slice(1);
  }
  if (rawHref.startsWith("#")) {
    return "#REDACTED";
  }
  return rawHref;
}

function parseSnapshotQuery(
  searchParams: URLSearchParams,
): { ok: true; options: SnapshotOptions } | { ok: false; reason: string } {
  const options: SnapshotOptions = {};
  const maxNodesRaw = searchParams.get("maxNodes");
  if (maxNodesRaw !== null) {
    if (!/^\d+$/.test(maxNodesRaw)) return { ok: false, reason: "invalid_maxNodes" };
    const maxNodes = Number.parseInt(maxNodesRaw, 10);
    if (maxNodes < 1 || maxNodes > 2_000) return { ok: false, reason: "invalid_maxNodes" };
    options.maxNodes = maxNodes;
  }
  const maxTextRaw = searchParams.get("maxTextLength");
  if (maxTextRaw !== null) {
    if (!/^\d+$/.test(maxTextRaw)) return { ok: false, reason: "invalid_maxTextLength" };
    const maxTextLength = Number.parseInt(maxTextRaw, 10);
    if (maxTextLength < 1 || maxTextLength > 2_000) {
      return { ok: false, reason: "invalid_maxTextLength" };
    }
    options.maxTextLength = maxTextLength;
  }
  const includeTextRaw = searchParams.get("includeText");
  if (includeTextRaw !== null) {
    if (includeTextRaw === "true" || includeTextRaw === "1") {
      options.includeText = true;
    } else if (includeTextRaw === "false" || includeTextRaw === "0") {
      options.includeText = false;
    } else {
      return { ok: false, reason: "invalid_includeText" };
    }
  }
  return { ok: true, options };
}

function sanitizeHandoffSnapshot(
  raw: RawSnapshotResult,
  meta: {
    handoffId: string;
    leaseId: string;
    snapshotId: number;
    snapshotMs: number;
    capturedAtMs: number;
  },
): HandoffPageSnapshot {
  const redactedUrl = redactUrl(raw.url);
  const hrefReplacements = new Map<string, string>();
  const sanitizedNodes: Record<string, SnapshotNode> = {};
  for (const [ref, node] of Object.entries(raw.nodes)) {
    if (node.href) {
      const safeHref = redactSnapshotHref(node.href);
      if (safeHref !== node.href) {
        hrefReplacements.set(node.href, safeHref);
      }
      sanitizedNodes[ref] = { ...node, href: safeHref };
    } else {
      sanitizedNodes[ref] = node;
    }
  }

  const sanitizedLines = raw.lines.map((line, index) => {
    if (index === 0) {
      return `page "${raw.title}" (${redactedUrl})`;
    }
    let next = line;
    for (const [origHref, safeHref] of hrefReplacements) {
      if (next.includes(`href=${origHref}`)) {
        next = next.replaceAll(`href=${origHref}`, `href=${safeHref}`);
      }
    }
    return next;
  });

  const tree = sanitizedLines.join("\n");
  const estimatedTokens = tree ? Math.ceil(tree.length / 4) : 0;

  return attachSnapshotHelpers({
    handoffId: meta.handoffId,
    leaseId: meta.leaseId,
    snapshotId: meta.snapshotId,
    url: redactedUrl,
    redactedUrl,
    title: raw.title,
    tree,
    nodes: sanitizedNodes,
    nodeCount: raw.nodeCount,
    interactiveCount: raw.interactiveCount,
    diffMode: "full",
    estimatedTokens,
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
  const requestedTtl = options.ttlMs ?? DEFAULT_HANDOFF_TTL_MS;
  const expiresAtMs = Math.min(handle.deadlineMs, now + requestedTtl);
  if (expiresAtMs <= now) {
    throw new Error(`Lease ${options.leaseId} deadline has already elapsed`);
  }

  const handoffId = `ho_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
  const reason: HandoffReason = options.reason ?? "manual";
  const { token, tokenHash } = generateScopedTokenSecret("handoff");
  const quality = Math.min(100, Math.max(10, options.quality ?? 70));
  const maxWidth = options.maxWidth ?? 1280;
  const maxHeight = options.maxHeight ?? 720;
  const everyNthFrame = Math.max(1, options.everyNthFrame ?? 1);
  const profileSaveAvailable = Boolean(options.profileSaveAvailable);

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

  const emitAudit = (
    event: Omit<HandoffAuditEvent, "handoffId" | "leaseId" | "generation" | "atMs">,
  ): void => {
    if (!options.onAudit) return;
    try {
      options.onAudit({
        ...event,
        handoffId,
        leaseId: options.leaseId,
        generation: options.generation,
        atMs: Date.now(),
      });
    } catch {
      // ignore audit listener errors
    }
  };

  const readRedactedPageUrl = async (): Promise<string> => {
    try {
      const meta = await handle.runReadOnlyProbe<{ url: string; title: string }>({
        kind: "page_location",
      });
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
        { scope: "session", sessionId: handle.sessionId },
      );
      if (tree.frameTree?.frame?.url) {
        lastRedactedUrl = redactUrl(tree.frameTree.frame.url);
        return lastRedactedUrl;
      }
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
      }>("Page.getLayoutMetrics", undefined, { scope: "session", sessionId: handle.sessionId });
      const vp = metrics.cssLayoutViewport ?? metrics.layoutViewport;
      if (typeof vp?.clientWidth === "number" && vp.clientWidth > 0) {
        viewportWidth = Math.round(vp.clientWidth);
      }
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
    if (!rawToken || rawToken.trim().length === 0) {
      return { ok: false, reason: "missing_handoff_token" };
    }
    const candidateHash = hashScopedToken(rawToken);
    if (!safeTokenHashEqual(tokenHash, candidateHash)) {
      return { ok: false, reason: "invalid_handoff_token" };
    }
    return { ok: true };
  };

  const hub = new ScreencastHub({
    handle,
    quality,
    maxWidth,
    maxHeight,
    everyNthFrame,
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

  const dispatchInput = async (
    rawToken: string,
    event: HandoffInputEvent,
  ): Promise<{ ok: true } | { ok: false; status: number; reason: string }> => {
    const assertStillAllowed = (): { ok: true } | { ok: false; status: number; reason: string } => {
      const auth = verifyAuth(rawToken);
      if (!auth.ok) return { ok: false, status: 401, reason: auth.reason };
      if (status !== "paused") {
        return { ok: false, status: 409, reason: "handoff_not_paused" };
      }
      return { ok: true };
    };

    const sessionOpts = { scope: "session" as const, sessionId: handle.sessionId };

    if (event.type === "click") {
      const button = event.button ?? "left";
      const clickCount = event.clickCount ?? 1;
      const buttons = button === "left" ? 1 : button === "right" ? 2 : 4;

      let check = assertStillAllowed();
      if (!check.ok) return check;
      await handle.dispatchGuardedCdp(
        "Input.dispatchMouseEvent",
        { type: "mouseMoved", x: event.x, y: event.y, buttons: 0 },
        sessionOpts,
      );

      check = assertStillAllowed();
      if (!check.ok) return check;
      await handle.dispatchGuardedCdp(
        "Input.dispatchMouseEvent",
        { type: "mousePressed", x: event.x, y: event.y, button, buttons, clickCount },
        sessionOpts,
      );

      check = assertStillAllowed();
      if (!check.ok) return check;
      await handle.dispatchGuardedCdp(
        "Input.dispatchMouseEvent",
        { type: "mouseReleased", x: event.x, y: event.y, button, buttons: 0, clickCount },
        sessionOpts,
      );
      return { ok: true };
    }

    if (event.type === "move") {
      const check = assertStillAllowed();
      if (!check.ok) return check;
      await handle.dispatchGuardedCdp(
        "Input.dispatchMouseEvent",
        { type: "mouseMoved", x: event.x, y: event.y, buttons: 0 },
        sessionOpts,
      );
      return { ok: true };
    }

    if (event.type === "scroll") {
      const check = assertStillAllowed();
      if (!check.ok) return check;
      await handle.dispatchGuardedCdp(
        "Input.dispatchMouseEvent",
        {
          type: "mouseWheel",
          x: event.x ?? Math.round(viewportWidth / 2),
          y: event.y ?? Math.round(viewportHeight / 2),
          deltaX: event.deltaX ?? 0,
          deltaY: event.deltaY,
        },
        sessionOpts,
      );
      return { ok: true };
    }

    if (event.type === "type") {
      const check = assertStillAllowed();
      if (!check.ok) return check;
      await handle.dispatchGuardedCdp("Input.insertText", { text: event.text }, sessionOpts);
      return { ok: true };
    }

    if (event.type === "navigate") {
      const check = assertStillAllowed();
      if (!check.ok) return check;
      if (event.action === "reload") {
        await handle.dispatchGuardedCdp("Page.reload", {}, sessionOpts);
        return { ok: true };
      }
      const history = await handle.dispatchGuardedCdp<{
        currentIndex?: number;
        entries?: Array<{ id?: number }>;
      }>("Page.getNavigationHistory", {}, sessionOpts);
      const idx = typeof history.currentIndex === "number" ? history.currentIndex : -1;
      const entries = Array.isArray(history.entries) ? history.entries : [];
      const nextIdx = event.action === "back" ? idx - 1 : idx + 1;
      const target = nextIdx >= 0 && nextIdx < entries.length ? entries[nextIdx] : undefined;
      if (target && typeof target.id === "number") {
        const recheck = assertStillAllowed();
        if (!recheck.ok) return recheck;
        await handle.dispatchGuardedCdp("Page.navigateToHistoryEntry", { entryId: target.id }, sessionOpts);
      }
      return { ok: true };
    }

    const desc = resolveKeyDescriptor(event.key);
    let check = assertStillAllowed();
    if (!check.ok) return check;
    if (desc.insertTextOnly && desc.text) {
      await handle.dispatchGuardedCdp("Input.insertText", { text: desc.text }, sessionOpts);
      return { ok: true };
    }
    const modifiers = desc.shift ? CDP_MODIFIER_SHIFT : 0;
    await handle.dispatchGuardedCdp(
      "Input.dispatchKeyEvent",
      {
        type: desc.text ? "keyDown" : "rawKeyDown",
        key: desc.key,
        code: desc.code,
        windowsVirtualKeyCode: desc.keyCode,
        modifiers,
        ...(desc.text ? { text: desc.text, unmodifiedText: desc.unmodifiedText ?? desc.text } : {}),
      },
      sessionOpts,
    );

    check = assertStillAllowed();
    if (!check.ok) return check;
    await handle.dispatchGuardedCdp(
      "Input.dispatchKeyEvent",
      {
        type: "keyUp",
        key: desc.key,
        code: desc.code,
        windowsVirtualKeyCode: desc.keyCode,
        modifiers,
      },
      sessionOpts,
    );
    return { ok: true };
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

  const server = http.createServer(async (req, res) => {
    const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const safePath = redactUrl(`${parsedUrl.pathname}${parsedUrl.search}`);
    const pathname = parsedUrl.pathname;
    const method = (req.method ?? "GET").toUpperCase();

    if (
      (pathname === inputPath || pathname === resumePath || pathname === cancelPath) &&
      method === "POST" &&
      isCrossOriginBrowserMutation(req, serverOrigin)
    ) {
      emitAudit({ type: "http_rejected", path: safePath, reason: "cross_origin_mutation_blocked" });
      writeJson(res, 403, { error: "forbidden", reason: "cross_origin_mutation_blocked" });
      return;
    }

    if (pathname === viewPath) {
      if (method !== "GET") {
        writeJson(res, 405, { error: "method_not_allowed" }, { allow: "GET" });
        return;
      }
      if (closed || tokenRevoked || Date.now() > expiresAtMs || !isLeaseActive()) {
        emitAudit({ type: "http_rejected", path: viewPath, reason: "handoff_inactive" });
        writeJson(res, 401, { error: "unauthorized", reason: "handoff_inactive" });
        return;
      }
      emitAudit({ type: "ui_served", path: viewPath });
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        "x-frame-options": "DENY",
        "content-security-policy":
          "default-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'",
      });
      res.end(HANDOFF_UI_TEMPLATE);
      return;
    }

    const isMutationPath = pathname === inputPath || pathname === resumePath || pathname === cancelPath;
    const rawToken = extractRequestToken(req, parsedUrl, !isMutationPath);

    const auth = verifyAuth(rawToken);
    if (!auth.ok) {
      emitAudit({ type: "http_rejected", path: safePath, reason: auth.reason });
      writeJson(res, 401, { error: "unauthorized", reason: auth.reason });
      return;
    }

    if (pathname === basePath) {
      if (method !== "GET") {
        writeJson(res, 405, { error: "method_not_allowed" }, { allow: "GET" });
        return;
      }
      emitAudit({ type: "ui_served", path: basePath });
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        "x-frame-options": "DENY",
        "content-security-policy":
          "default-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'",
      });
      res.end(HANDOFF_UI_TEMPLATE);
      return;
    }

    if (pathname === statusPath) {
      if (method !== "GET") {
        writeJson(res, 405, { error: "method_not_allowed" }, { allow: "GET" });
        return;
      }
      const redactedUrl = await readRedactedPageUrl();
      const postAuth = verifyAuth(rawToken);
      if (!postAuth.ok) {
        writeJson(res, 401, { error: "unauthorized", reason: postAuth.reason });
        return;
      }
      const snapshot: HandoffStatusSnapshot = {
        handoffId,
        leaseId: options.leaseId,
        status,
        reason,
        redactedUrl,
        expiresAtMs,
        humanInteractionSeq,
        viewport: { width: viewportWidth, height: viewportHeight },
        profileSaveAvailable,
      };
      writeJson(res, 200, snapshot);
      return;
    }

    if (pathname === framePath) {
      if (method !== "GET") {
        writeJson(res, 405, { error: "method_not_allowed" }, { allow: "GET" });
        return;
      }
      const wantFresh = parsedUrl.searchParams.get("fresh") === "1";
      if (!hub.latestFrame || wantFresh) {
        await hub.captureOnDemand();
        const postAuth = verifyAuth(rawToken);
        if (!postAuth.ok) {
          writeJson(res, 401, { error: "unauthorized", reason: postAuth.reason });
          return;
        }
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
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        "content-length": String(bytes.byteLength),
      });
      res.end(bytes);
      return;
    }

    if (pathname === snapshotPath) {
      if (method !== "GET") {
        writeJson(res, 405, { error: "method_not_allowed" }, { allow: "GET" });
        return;
      }
      const parsedQuery = parseSnapshotQuery(parsedUrl.searchParams);
      if (!parsedQuery.ok) {
        writeJson(res, 400, { error: "invalid_request", reason: parsedQuery.reason });
        return;
      }
      const startedPerf = performance.now();
      const capturedAtMs = Date.now();
      try {
        const raw = await handle.runReadOnlyProbe<RawSnapshotResult>({
          kind: "snapshot",
          options: parsedQuery.options,
        });
        const postAuth = verifyAuth(rawToken);
        if (!postAuth.ok) {
          writeJson(res, 401, { error: "unauthorized", reason: postAuth.reason });
          return;
        }
        const snapshotMs = Math.max(1, Math.round(performance.now() - startedPerf));
        snapshotSeq += 1;
        const snapshot = sanitizeHandoffSnapshot(raw, {
          handoffId,
          leaseId: options.leaseId,
          snapshotId: snapshotSeq,
          snapshotMs,
          capturedAtMs,
        });
        lastRedactedUrl = snapshot.redactedUrl;
        emitAudit({ type: "snapshot_captured", path: snapshotPath });
        writeJson(res, 200, snapshot);
      } catch (error) {
        const postErrAuth = verifyAuth(rawToken);
        if (!postErrAuth.ok) {
          writeJson(res, 401, { error: "unauthorized", reason: postErrAuth.reason });
          return;
        }
        const msg = error instanceof Error ? error.message : String(error);
        writeJson(res, 500, { error: "snapshot_failed", reason: redactUrl(msg) });
      }
      return;
    }

    if (pathname === streamPath) {
      if (method !== "GET") {
        writeJson(res, 405, { error: "method_not_allowed" }, { allow: "GET" });
        return;
      }
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        connection: "keep-alive",
      });
      res.write(": connected\n\n");

      const ttlRemaining = Math.max(1, expiresAtMs - Date.now());
      const viewer = hub.addViewer(req, res, ttlRemaining);
      emitAudit({ type: "stream_connected", path: streamPath });

      if (!hub.latestFrame) {
        void hub.captureOnDemand().then((frame) => {
          if (!frame || !viewer.isActive()) return;
          const postAuth = verifyAuth(rawToken);
          if (!postAuth.ok || status !== "paused") {
            viewer.remove();
            return;
          }
          hub.broadcastFrame(frame);
        });
      }
      return;
    }

    if (pathname === inputPath) {
      if (method !== "POST") {
        writeJson(res, 405, { error: "method_not_allowed" }, { allow: "POST" });
        return;
      }
      if (status !== "paused" || resolving) {
        writeJson(res, 409, { error: "conflict", reason: "handoff_not_paused" });
        return;
      }
      const parsedBody = await readJsonObjectBody(req, false);
      const postBodyAuth = verifyAuth(rawToken);
      if (!postBodyAuth.ok) {
        writeJson(res, 401, { error: "unauthorized", reason: postBodyAuth.reason });
        return;
      }
      if (status !== "paused" || resolving) {
        writeJson(res, 409, { error: "conflict", reason: "handoff_not_paused" });
        return;
      }
      if (!parsedBody.ok) {
        writeJson(res, parsedBody.status, { error: "invalid_request", reason: parsedBody.reason });
        return;
      }
      const validated = validateInputEvent(
        parsedBody.value,
        Math.round(viewportWidth / 2),
        Math.round(viewportHeight / 2),
      );
      if (!validated.ok) {
        writeJson(res, 400, { error: "invalid_request", reason: validated.reason });
        return;
      }
      if (!rawToken) {
        writeJson(res, 401, { error: "unauthorized", reason: "missing_token" });
        return;
      }
      let resolveTracked!: () => void;
      const trackedInput = new Promise<void>((resolve) => {
        resolveTracked = resolve;
      });
      pendingInputs.add(trackedInput);
      try {
        const dispatched = await dispatchInput(rawToken, validated.event);
        if (!dispatched.ok) {
          writeJson(res, dispatched.status, {
            error: dispatched.status === 401 ? "unauthorized" : "conflict",
            reason: dispatched.reason,
          });
          return;
        }
        const postDispatchAuth = verifyAuth(rawToken);
        if (!postDispatchAuth.ok) {
          writeJson(res, 401, { error: "unauthorized", reason: postDispatchAuth.reason });
          return;
        }
        humanInteractionSeq += 1;
        const currentSeq = humanInteractionSeq;
        if (options.onHumanInput) {
          try {
            options.onHumanInput(currentSeq, validated.event);
          } catch {
            // ignore human input hook errors
          }
        }
        emitAudit({ type: "input_dispatched", path: inputPath, inputType: validated.event.type });
        writeJson(res, 200, {
          ok: true,
          type: validated.event.type,
          humanInteractionSeq: currentSeq,
        });
      } catch (error) {
        const postErrAuth = verifyAuth(rawToken);
        if (!postErrAuth.ok) {
          writeJson(res, 401, { error: "unauthorized", reason: postErrAuth.reason });
          return;
        }
        const msg = error instanceof Error ? error.message : String(error);
        writeJson(res, 500, { error: "input_failed", reason: redactUrl(msg) });
      } finally {
        pendingInputs.delete(trackedInput);
        resolveTracked();
      }
      return;
    }

    if (pathname === resumePath) {
      if (method !== "POST") {
        writeJson(res, 405, { error: "method_not_allowed" }, { allow: "POST" });
        return;
      }
      const parsedBody = await readJsonObjectBody(req, true);
      const postBodyAuth = verifyAuth(rawToken);
      if (!postBodyAuth.ok) {
        writeJson(res, 401, { error: "unauthorized", reason: postBodyAuth.reason });
        return;
      }
      if (!parsedBody.ok) {
        writeJson(res, parsedBody.status, { error: "invalid_request", reason: parsedBody.reason });
        return;
      }
      if (parsedBody.value.saveProfile !== undefined && typeof parsedBody.value.saveProfile !== "boolean") {
        writeJson(res, 400, { error: "invalid_request", reason: "saveProfile_must_be_boolean" });
        return;
      }
      if (status !== "paused" || resolving) {
        writeJson(res, 409, { error: "conflict", reason: "handoff_not_paused" });
        return;
      }

      resolving = true;
      if (pendingInputs.size > 0) {
        await Promise.allSettled([...pendingInputs]);
      }
      const postDrainAuth = verifyAuth(rawToken);
      if (!postDrainAuth.ok) {
        resolving = false;
        writeJson(res, 401, { error: "unauthorized", reason: postDrainAuth.reason });
        return;
      }
      const saveProfile =
        parsedBody.value.saveProfile !== undefined ? parsedBody.value.saveProfile : profileSaveAvailable;

      let resumeResult: HandoffResumeResult | undefined;
      try {
        if (options.onResume) {
          resumeResult = await options.onResume({ saveProfile, humanInteractionSeq });
        }
      } catch (error) {
        resolving = false;
        const postErrAuth = verifyAuth(rawToken);
        if (!postErrAuth.ok) {
          writeJson(res, 401, { error: "unauthorized", reason: postErrAuth.reason });
          return;
        }
        const msg = error instanceof Error ? error.message : String(error);
        writeJson(res, 500, { error: "resume_failed", reason: redactUrl(msg) });
        return;
      }

      const redactedUrl = await readRedactedPageUrl();
      const postResumeAuth = verifyAuth(rawToken);
      if (!postResumeAuth.ok) {
        resolving = false;
        writeJson(res, 401, { error: "unauthorized", reason: postResumeAuth.reason });
        return;
      }

      status = "resumed";
      tokenRevoked = true;
      resolving = false;
      await hub.stop();

      const resolution: HandoffResolution = {
        handoffId,
        leaseId: options.leaseId,
        status: "resumed",
        reason,
        redactedUrl,
        resolvedAtMs: Date.now(),
        profileSaved: Boolean(resumeResult?.profileSaved ?? resumeResult?.profileMetadata),
        ...(resumeResult?.profileMetadata ? { profileMetadata: resumeResult.profileMetadata } : {}),
      };
      emitAudit({ type: "resumed", path: resumePath });
      resolveOutcome(resolution);
      writeJson(res, 200, {
        ok: true,
        handoffId,
        leaseId: options.leaseId,
        status: "resumed",
        reason,
        redactedUrl,
        expiresAtMs,
        profileSaved: resolution.profileSaved,
        ...(resolution.profileMetadata ? { profileMetadata: resolution.profileMetadata } : {}),
      });
      return;
    }

    if (pathname === cancelPath) {
      if (method !== "POST") {
        writeJson(res, 405, { error: "method_not_allowed" }, { allow: "POST" });
        return;
      }
      const parsedBody = await readJsonObjectBody(req, true);
      const postBodyAuth = verifyAuth(rawToken);
      if (!postBodyAuth.ok) {
        writeJson(res, 401, { error: "unauthorized", reason: postBodyAuth.reason });
        return;
      }
      if (!parsedBody.ok) {
        writeJson(res, parsedBody.status, { error: "invalid_request", reason: parsedBody.reason });
        return;
      }
      if (status !== "paused" || resolving) {
        writeJson(res, 409, { error: "conflict", reason: "handoff_not_paused" });
        return;
      }

      resolving = true;
      if (pendingInputs.size > 0) {
        await Promise.allSettled([...pendingInputs]);
      }
      const redactedUrl = await readRedactedPageUrl();
      const postReadAuth = verifyAuth(rawToken);
      if (!postReadAuth.ok) {
        resolving = false;
        writeJson(res, 401, { error: "unauthorized", reason: postReadAuth.reason });
        return;
      }

      status = "cancelled";
      tokenRevoked = true;
      resolving = false;
      await hub.stop();
      if (options.onCancel) {
        try {
          await options.onCancel({ humanInteractionSeq });
        } catch {
          // ignore callback errors on cancel
        }
      }

      const resolution: HandoffResolution = {
        handoffId,
        leaseId: options.leaseId,
        status: "cancelled",
        reason,
        redactedUrl,
        resolvedAtMs: Date.now(),
        profileSaved: false,
      };
      emitAudit({ type: "cancelled", path: cancelPath });
      resolveOutcome(resolution);
      writeJson(res, 200, {
        ok: true,
        handoffId,
        leaseId: options.leaseId,
        status: "cancelled",
        reason,
        redactedUrl,
        expiresAtMs,
      });
      return;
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
  const url = `${origin}${basePath}`;
  const statusUrl = `${origin}${statusPath}`;
  const streamUrl = `${origin}${streamPath}`;
  const frameUrl = `${origin}${framePath}`;
  const snapshotUrl = `${origin}${snapshotPath}`;
  const inputUrl = `${origin}${inputPath}`;
  const resumeUrl = `${origin}${resumePath}`;
  const cancelUrl = `${origin}${cancelPath}`;

  let ttlTimer: ReturnType<typeof setTimeout> | undefined;
  let unsubscribeControlClose: () => void = () => {};

  const closeInternal = async (markExpired: boolean): Promise<void> => {
    if (closed) return;
    closed = true;
    tokenRevoked = true;
    if (ttlTimer !== undefined) {
      clearTimeout(ttlTimer);
      ttlTimer = undefined;
    }
    unsubscribeControlClose();
    if (status === "paused") {
      status = "expired";
      if (markExpired) {
        emitAudit({ type: "expired", path: basePath });
        if (options.onExpire) {
          try {
            await options.onExpire();
          } catch {
            // ignore
          }
        }
      }
      resolveOutcome({
        handoffId,
        leaseId: options.leaseId,
        status: "expired",
        reason,
        redactedUrl: lastRedactedUrl,
        resolvedAtMs: Date.now(),
        profileSaved: false,
      });
    }
    await hub.stop();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      if (typeof server.closeAllConnections === "function") {
        server.closeAllConnections();
      }
    });
  };

  const expireAndClose = (): Promise<void> => closeInternal(true);

  unsubscribeControlClose = handle.onClose(() => {
    void expireAndClose();
  });

  const remainingMs = Math.max(1, expiresAtMs - Date.now());
  ttlTimer = setTimeout(() => {
    void expireAndClose();
  }, remainingMs);

  return {
    handoffId,
    leaseId: options.leaseId,
    generation: options.generation,
    reason,
    port,
    url,
    statusUrl,
    streamUrl,
    frameUrl,
    snapshotUrl,
    inputUrl,
    resumeUrl,
    cancelUrl,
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
