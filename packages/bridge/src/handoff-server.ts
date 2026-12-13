import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import http from "node:http";
import type net from "node:net";
import {
  attachSnapshotHelpers,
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
  type PageSnapshot,
  type SnapshotNode,
  type SnapshotOptions,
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
const NO_STORE_HEADERS = { "cache-control": "no-store", "referrer-policy": "no-referrer" };

const DEFAULT_HANDOFF_TTL_MS = 5 * 60_000;
const MAX_JSON_BODY_BYTES = 64 * 1024;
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

type Failure = { ok: false; status: number; reason: string };
type ProfileOutcome = Pick<HandoffResolution, "profileSaved" | "profileMetadata">;
type ViewerHandle = Awaited<ReturnType<SharedScreencast["addSink"]>>;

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
  // Handoff's own viewers on the control's shared screencast; resolving detaches only these.
  const viewers = new Set<ViewerHandle>();
  const detachViewers = () => {
    for (const viewer of [...viewers]) viewer.remove();
    viewers.clear();
  };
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

  const screencast = handle.screencast;
  const viewport = () =>
    screencast.streaming
      ? { width: screencast.width, height: screencast.height }
      : { width: viewportWidth, height: viewportHeight };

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
      if (req.destroyed || !verifyAuth(rawToken).ok || status !== "paused" || resolving) {
        viewer.remove();
        return;
      }
      viewers.add(viewer);
      emitAudit({ type: "stream_connected", path: streamPath });
      return;
    }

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
        const allowed = () => verifyAuth(rawToken).ok && status === "paused";
        const { dispatched } = await dispatchHumanInput(handle, event, {
          beforeEachStep: allowed,
          viewportSize: viewport,
        });
        if (!reauth()) return;
        if (!dispatched) return fail(409, "conflict", "handoff_not_paused");
        humanInteractionSeq += 1;
        const currentSeq = humanInteractionSeq;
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
      detachViewers();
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
      return status;
    },
    get isClosed(): boolean {
      return closed;
    },
    get activeViewers(): number {
      for (const viewer of viewers) if (!viewer.isActive()) viewers.delete(viewer);
      return viewers.size;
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
