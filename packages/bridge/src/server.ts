import { randomBytes } from "node:crypto";
import {
  type BrowserControl,
  type ControlRole,
  hashScopedToken,
  MAX_CDP_TICKET_TTL_MS,
  MIN_CDP_TICKET_TTL_MS,
  matchCdpDiscoveryPath,
  safeTokenHashEqual,
  WIRE_LIMITS,
} from "@belljar/contracts";
import { getGuardedControlBridge } from "@belljar/engine/internal";
import type { Server, ServerWebSocket } from "bun";
import { createCdpGateway } from "./cdp-gateway.ts";
import { redactBridgeUrl } from "./policy.ts";
import { type BoundedWsAdapter, createBoundedWsSocket } from "./ws-backpressure.ts";

export interface CdpBridgeAuditEvent {
  type: "http_rejected" | "ws_connected" | "ws_closed" | "cdp_denied";
  leaseId: string;
  generation: number;
  role: ControlRole;
  path?: string;
  method?: string;
  reason?: string;
  atMs: number;
}

export type VerifyBridgeTokenResult =
  | boolean
  | {
      ok: boolean;
      role?: ControlRole;
      tokenId?: string;
      reason?: string;
    };

export type VerifyBridgeTokenFn = (
  rawToken: string,
  context: { leaseId: string; generation: number; role: ControlRole },
) => VerifyBridgeTokenResult;

export interface CdpBridgeServerOptions {
  control: BrowserControl;
  leaseId: string;
  generation: number;
  role: ControlRole;
  tokenHash?: string;
  verifyToken?: VerifyBridgeTokenFn;
  allowRawRuntimeEnable?: boolean;
  allowedDownloadDir?: string;
  /** Owner sockets write as this driver on the lease's writer gate (default: one driver per lease). */
  writerId?: string;
  deadlineMs?: number;
  onAudit?: (event: CdpBridgeAuditEvent) => void;
}

export interface CdpBridgeTicket {
  readonly token: string;
  readonly expiresAtMs: number;
  readonly httpUrl: string;
  readonly wsUrl: string;
}

export interface CdpBridgeServer {
  readonly leaseId: string;
  readonly generation: number;
  readonly role: ControlRole;
  readonly port: number;
  readonly httpUrl: string;
  readonly wsUrl: string;
  readonly isClosed: boolean;
  readonly activeConnections: number;
  issueTicket(ttlMs?: number): CdpBridgeTicket;
  revoke(reason?: string): void;
  close(): Promise<void>;
}

interface BridgeSocketData {
  readonly rawToken?: string;
  readonly ticketId?: string;
}

type BridgeSocket = BoundedWsAdapter & { readonly data: BridgeSocketData };

type AccessResult =
  | { ok: true; rawToken?: string; ticketId?: string; rawTicket?: string }
  | { ok: false; status: 401 | 403 | 410; reason: string };

/** Local bridge close code for revocation, lease end and deadline (kept for existing clients). */
const BRIDGE_CLOSED = 4001;
const DEFAULT_BRIDGE_TICKET_TTL_MS = 30_000;

interface StoredBridgeTicket {
  readonly id: string;
  readonly hash: string;
  readonly expiresAtMs: number;
}

function extractRawToken(req: Request, url: URL): string | undefined {
  const bearer = req.headers
    .get("authorization")
    ?.match(/^Bearer\s+(.+)$/i)?.[1]
    ?.trim();
  return bearer || url.searchParams.get("token")?.trim() || undefined;
}

function jsonHttpResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function denialStatus(reason: string): 401 | 403 {
  return reason.includes("expired") || reason.includes("revoked") || reason.includes("role") ? 403 : 401;
}

/**
 * Loopback HTTP/WS adapter for one lease control: token auth, deadline and audit live here; every
 * CDP command, event and limit goes through the same `createCdpGateway` the daemon uses.
 */
function requireBridge(options: CdpBridgeServerOptions) {
  if (!options.tokenHash && !options.verifyToken) {
    throw new Error("createCdpBridgeServer requires tokenHash and/or verifyToken (fail-closed auth)");
  }
  if (options.control.role !== options.role) {
    throw new Error(`Bridge role "${options.role}" does not match control role "${options.control.role}"`);
  }
  const handle = getGuardedControlBridge(options.control);
  if (!handle) {
    throw new Error("BrowserControl does not provide a guarded CDP bridge handle");
  }
  if (typeof Bun === "undefined") {
    throw new Error(
      "openCdpEndpoint() needs the Bun runtime: the local CDP bridge serves its loopback HTTP/WebSocket endpoint " +
        "with Bun.serve, which Node.js does not have. From Node.js, run `belljar daemon` (or the fleet router) " +
        "and connect Playwright/Puppeteer with connectOverCDP to the lease's remote /cdp endpoint instead.",
    );
  }
  return handle;
}

function createVerifier(
  options: CdpBridgeServerOptions,
  handle: NonNullable<ReturnType<typeof getGuardedControlBridge>>,
  deadlineMs: number,
  isRevoked: () => boolean,
) {
  return (rawToken: string | undefined): AccessResult => {
    if (isRevoked()) return { ok: false, status: 403, reason: "bridge_revoked" };
    if (Date.now() > deadlineMs) return { ok: false, status: 403, reason: "lease_expired" };
    try {
      handle.assertControlActive();
    } catch {
      return { ok: false, status: 403, reason: "lease_inactive" };
    }
    if (!rawToken) return { ok: false, status: 401, reason: "missing_token" };
    if (options.tokenHash && !safeTokenHashEqual(options.tokenHash, hashScopedToken(rawToken))) {
      return { ok: false, status: 401, reason: "invalid_token" };
    }
    if (!options.verifyToken) return { ok: true, rawToken };
    let verified: VerifyBridgeTokenResult;
    try {
      verified = options.verifyToken(rawToken, {
        leaseId: options.leaseId,
        generation: options.generation,
        role: options.role,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      return { ok: false, status: denialStatus(message), reason: "token_verification_failed" };
    }
    if (typeof verified === "boolean") {
      return verified
        ? { ok: true, rawToken }
        : { ok: false, status: 401, reason: "token_verification_failed" };
    }
    if (!verified.ok) {
      const reason = verified.reason ?? "invalid_token";
      return { ok: false, status: denialStatus(reason), reason };
    }
    if (verified.role && verified.role !== options.role) {
      return { ok: false, status: 403, reason: "role_mismatch" };
    }
    return { ok: true, rawToken };
  };
}
function createBridgeTicketStore(
  verifyBridgeActive: () => { ok: true } | { ok: false; status: 403; reason: string },
  deadlineMs: number,
) {
  const tickets = new Map<string, StoredBridgeTicket>();
  return {
    issue(httpUrl: string, wsUrl: string, ttlMs = DEFAULT_BRIDGE_TICKET_TTL_MS): CdpBridgeTicket {
      const active = verifyBridgeActive();
      if (!active.ok) throw new Error(`Cannot issue ticket: ${active.reason}`);
      const clampedTtl = Math.min(MAX_CDP_TICKET_TTL_MS, Math.max(MIN_CDP_TICKET_TTL_MS, Math.floor(ttlMs)));
      const now = Date.now();
      for (const [k, rec] of tickets) if (now > rec.expiresAtMs) tickets.delete(k);
      const id = randomBytes(8).toString("hex");
      const secret = randomBytes(24).toString("base64url");
      const token = `belljar_t1_${id}_${secret}`;
      const expiresAtMs = Math.min(deadlineMs, now + clampedTtl);
      tickets.set(id, { id, hash: hashScopedToken(token), expiresAtMs });
      const qs = `?ticket=${encodeURIComponent(token)}`;
      return { token, expiresAtMs, httpUrl: `${httpUrl}${qs}`, wsUrl: `${wsUrl}${qs}` };
    },
    verify(rawTicket: string): AccessResult {
      const active = verifyBridgeActive();
      if (!active.ok) return active;
      if (rawTicket.startsWith("belljar_sk_")) {
        return { ok: false, status: 401, reason: "api_key_in_url_forbidden" };
      }
      if (!rawTicket.startsWith("belljar_t1_")) {
        return { ok: false, status: 401, reason: "invalid_ticket_format" };
      }
      const rest = rawTicket.slice("belljar_t1_".length);
      const sep = rest.indexOf("_");
      if (sep <= 0) return { ok: false, status: 401, reason: "invalid_ticket_format" };
      const id = rest.slice(0, sep);
      const stored = tickets.get(id);
      if (!stored || !safeTokenHashEqual(stored.hash, hashScopedToken(rawTicket))) {
        return { ok: false, status: 401, reason: "invalid_ticket" };
      }
      if (Date.now() > stored.expiresAtMs) {
        tickets.delete(id);
        return { ok: false, status: 410, reason: "ticket_expired" };
      }
      return { ok: true, ticketId: id, rawTicket };
    },
    clear(): void {
      tickets.clear();
    },
  };
}

function createBridgeFetchHandler(params: {
  options: CdpBridgeServerOptions;
  cdpPath: string;
  getWsUrl: () => string;
  gateway: Awaited<ReturnType<typeof createCdpGateway<BridgeSocket>>>;
  verifyRequest: (req: Request, url: URL) => AccessResult;
  emitAudit: (event: Omit<CdpBridgeAuditEvent, "leaseId" | "generation" | "role" | "atMs">) => void;
}) {
  const { options, cdpPath, getWsUrl, gateway, verifyRequest, emitAudit } = params;
  return async (req: Request, srv: Server<BridgeSocketData>): Promise<Response | undefined> => {
    const url = new URL(req.url);
    const safePath = redactBridgeUrl(`${url.pathname}${url.search}`);
    const access = verifyRequest(req, url);
    if (!access.ok) {
      emitAudit({ type: "http_rejected", path: safePath, reason: access.reason });
      return jsonHttpResponse({ error: "unauthorized", reason: access.reason }, access.status);
    }
    const discovery = req.method === "GET" ? matchCdpDiscoveryPath(url.pathname) : null;
    if (discovery) {
      const baseWs = getWsUrl();
      const targetWsUrl = access.rawTicket
        ? `${baseWs}?ticket=${encodeURIComponent(access.rawTicket)}`
        : baseWs;
      return jsonHttpResponse(
        discovery === "version"
          ? await gateway.getVersionPayload(targetWsUrl)
          : await gateway.getTargetListPayload(targetWsUrl),
      );
    }
    if (url.pathname === cdpPath) {
      if (options.role === "owner" && gateway.activeConnections > 0) {
        emitAudit({ type: "http_rejected", path: safePath, reason: "owner_already_connected" });
        return jsonHttpResponse({ error: "conflict", reason: "owner_already_connected" }, 409);
      }
      const socketData: BridgeSocketData = access.ticketId
        ? { ticketId: access.ticketId }
        : { rawToken: access.rawToken ?? "" };
      if (srv.upgrade(req, { data: socketData })) return undefined;
      return jsonHttpResponse({ error: "upgrade_required" }, 426);
    }
    return jsonHttpResponse({ error: "not_found" }, 404);
  };
}

function createBridgeWebsocketHandler(gateway: Awaited<ReturnType<typeof createCdpGateway<BridgeSocket>>>) {
  const wsAdapters = new WeakMap<ServerWebSocket<BridgeSocketData>, BridgeSocket>();
  return {
    // Transport ceiling only: the gateway refuses frames over MAX_CDP_FRAME_BYTES with BACKPRESSURE.
    maxPayloadLength: 2 * WIRE_LIMITS.MAX_CDP_FRAME_BYTES,
    backpressureLimit: 2 * WIRE_LIMITS.MAX_CDP_BUFFERED_BYTES,
    closeOnBackpressureLimit: true,
    open(ws: ServerWebSocket<BridgeSocketData>) {
      const bounded = createBoundedWsSocket(ws, {
        onShed: () => gateway.detachSocket(adapter),
      });
      const adapter: BridgeSocket = { ...bounded, data: ws.data };
      wsAdapters.set(ws, adapter);
      const attached = gateway.attachSocket(adapter);
      if (!attached.ok) {
        wsAdapters.delete(ws);
        adapter.cleanup();
        ws.close(attached.code, attached.reason);
      }
    },
    message(ws: ServerWebSocket<BridgeSocketData>, message: string | Buffer) {
      const adapter = wsAdapters.get(ws);
      if (!adapter || adapter.isShed()) return;
      const text = typeof message === "string" ? message : Buffer.from(message).toString("utf8");
      void gateway.handleMessage(adapter, text);
    },
    drain(ws: ServerWebSocket<BridgeSocketData>) {
      wsAdapters.get(ws)?.onDrain();
    },
    close(ws: ServerWebSocket<BridgeSocketData>) {
      const adapter = wsAdapters.get(ws);
      if (adapter) {
        adapter.cleanup();
        gateway.detachSocket(adapter);
        wsAdapters.delete(ws);
      }
    },
  };
}

export async function createCdpBridgeServer(options: CdpBridgeServerOptions): Promise<CdpBridgeServer> {
  const handle = requireBridge(options);

  const deadlineMs = Math.min(options.deadlineMs ?? handle.deadlineMs, handle.deadlineMs);
  let closed = false;
  let revoked = false;

  const emitAudit = (event: Omit<CdpBridgeAuditEvent, "leaseId" | "generation" | "role" | "atMs">): void => {
    try {
      options.onAudit?.({
        ...event,
        leaseId: options.leaseId,
        generation: options.generation,
        role: options.role,
        atMs: Date.now(),
      });
    } catch {
      // audit listeners never break the bridge
    }
  };

  const verifyAccess = createVerifier(options, handle, deadlineMs, () => closed || revoked);
  const verifyBridgeActive = (): { ok: true } | { ok: false; status: 403; reason: string } => {
    if (closed || revoked) return { ok: false, status: 403, reason: "bridge_revoked" };
    if (Date.now() > deadlineMs) return { ok: false, status: 403, reason: "lease_expired" };
    try {
      handle.assertControlActive();
    } catch {
      return { ok: false, status: 403, reason: "lease_inactive" };
    }
    return { ok: true };
  };
  const ticketStore = createBridgeTicketStore(verifyBridgeActive, deadlineMs);

  const verifyRequest = (req: Request, url: URL): AccessResult => {
    const rawTicket = url.searchParams.get("ticket")?.trim();
    if (rawTicket && !req.headers.get("authorization")) return ticketStore.verify(rawTicket);
    const rawToken = extractRawToken(req, url);
    if (rawToken?.startsWith("belljar_sk_") && url.searchParams.has("token")) {
      return { ok: false, status: 401, reason: "api_key_in_url_forbidden" };
    }
    return verifyAccess(rawToken);
  };

  const gateway = await createCdpGateway<BridgeSocket>({
    control: options.control,
    leaseId: options.leaseId,
    generation: options.generation,
    role: options.role,
    endedCloseCode: BRIDGE_CLOSED,
    verifyActive: (ws) => {
      const check = ws.data.ticketId ? verifyBridgeActive() : verifyAccess(ws.data.rawToken);
      return check.ok ? { ok: true } : { ok: false, closeCode: BRIDGE_CLOSED, reason: check.reason };
    },
    ...(options.allowRawRuntimeEnable ? { allowRawRuntimeEnable: true } : {}),
    ...(options.allowedDownloadDir ? { allowedDownloadDir: options.allowedDownloadDir } : {}),
    ...(options.writerId ? { writerId: options.writerId } : {}),
    onAudit: ({ type, method, reason }) =>
      emitAudit({ type, ...(method ? { method } : {}), ...(reason ? { reason } : {}) }),
  });

  let server: Server<BridgeSocketData> | null = null;
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  let unsubscribeControlClose: () => void = () => {};

  const closeInternal = async (reason: string): Promise<void> => {
    if (closed) return;
    closed = true;
    revoked = true;
    ticketStore.clear();
    clearTimeout(deadlineTimer);
    unsubscribeControlClose();
    gateway.close(BRIDGE_CLOSED, reason);
    server?.stop(true);
    server = null;
  };

  unsubscribeControlClose = handle.onClose(() => void closeInternal("Lease control closed"));
  deadlineTimer = setTimeout(
    () => void closeInternal("Lease deadline expired"),
    Math.max(1, deadlineMs - Date.now()),
  );

  const cdpPath = `/cdp/${options.leaseId}`;
  let wsUrl = "";
  server = Bun.serve<BridgeSocketData>({
    hostname: "127.0.0.1",
    port: 0,
    fetch: createBridgeFetchHandler({
      options,
      cdpPath,
      getWsUrl: () => wsUrl,
      gateway,
      verifyRequest,
      emitAudit,
    }),
    websocket: createBridgeWebsocketHandler(gateway),
  });

  const port = server.port ?? 0;
  const httpUrl = `http://127.0.0.1:${port}`;
  wsUrl = `ws://127.0.0.1:${port}${cdpPath}`;

  return {
    leaseId: options.leaseId,
    generation: options.generation,
    role: options.role,
    port,
    httpUrl,
    wsUrl,
    get isClosed(): boolean {
      return closed || gateway.isClosed;
    },
    get activeConnections(): number {
      return gateway.activeConnections;
    },
    issueTicket: (ttlMs?: number) => ticketStore.issue(httpUrl, wsUrl, ttlMs),
    revoke(reason = "Token revoked"): void {
      revoked = true;
      ticketStore.clear();
      gateway.revokeAll(BRIDGE_CLOSED, reason);
    },
    close(): Promise<void> {
      return closeInternal("Bridge closed");
    },
  };
}
