import {
  type BrowserControl,
  type ControlRole,
  hashScopedToken,
  safeTokenHashEqual,
  WIRE_LIMITS,
} from "@belljar/contracts";
import { getGuardedControlBridge } from "@belljar/engine/internal";
import type { Server, ServerWebSocket } from "bun";
import { createCdpGateway } from "./cdp-gateway.ts";
import { redactBridgeUrl } from "./policy.ts";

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

export interface CdpBridgeServer {
  readonly leaseId: string;
  readonly generation: number;
  readonly role: ControlRole;
  readonly port: number;
  readonly httpUrl: string;
  readonly wsUrl: string;
  readonly isClosed: boolean;
  readonly activeConnections: number;
  revoke(reason?: string): void;
  close(): Promise<void>;
}

interface BridgeSocketData {
  readonly rawToken: string;
}

type BridgeSocket = ServerWebSocket<BridgeSocketData>;

type AccessResult = { ok: true; rawToken: string } | { ok: false; status: 401 | 403; reason: string };

/** Local bridge close code for revocation, lease end and deadline (kept for existing clients). */
const BRIDGE_CLOSED = 4001;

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

  const gateway = await createCdpGateway<BridgeSocket>({
    control: options.control,
    leaseId: options.leaseId,
    generation: options.generation,
    role: options.role,
    endedCloseCode: BRIDGE_CLOSED,
    verifyActive: (ws) => {
      const access = verifyAccess(ws.data.rawToken);
      return access.ok ? { ok: true } : { ok: false, closeCode: BRIDGE_CLOSED, reason: access.reason };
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
  server = Bun.serve<BridgeSocketData>({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req, srv): Promise<Response | undefined> {
      const url = new URL(req.url);
      const safePath = redactBridgeUrl(`${url.pathname}${url.search}`);
      const access = verifyAccess(extractRawToken(req, url));
      if (!access.ok) {
        emitAudit({ type: "http_rejected", path: safePath, reason: access.reason });
        return jsonHttpResponse({ error: "unauthorized", reason: access.reason }, access.status);
      }

      const path = url.pathname.length > 1 ? url.pathname.replace(/\/$/, "") : url.pathname;
      if (req.method === "GET" && path === "/json/version") {
        return jsonHttpResponse(await gateway.getVersionPayload(wsUrl));
      }
      if (req.method === "GET" && (path === "/json/list" || path === "/json")) {
        return jsonHttpResponse(await gateway.getTargetListPayload(wsUrl));
      }
      if (url.pathname === cdpPath) {
        if (options.role === "owner" && gateway.activeConnections > 0) {
          emitAudit({ type: "http_rejected", path: safePath, reason: "owner_already_connected" });
          return jsonHttpResponse({ error: "conflict", reason: "owner_already_connected" }, 409);
        }
        if (srv.upgrade(req, { data: { rawToken: access.rawToken } })) return undefined;
        return jsonHttpResponse({ error: "upgrade_required" }, 426);
      }
      return jsonHttpResponse({ error: "not_found" }, 404);
    },
    websocket: {
      // Transport ceiling only: the gateway refuses frames over MAX_CDP_FRAME_BYTES with BACKPRESSURE.
      maxPayloadLength: 2 * WIRE_LIMITS.MAX_CDP_FRAME_BYTES,
      open(ws) {
        const attached = gateway.attachSocket(ws);
        if (!attached.ok) ws.close(attached.code, attached.reason);
      },
      message(ws, message) {
        const text = typeof message === "string" ? message : Buffer.from(message).toString("utf8");
        void gateway.handleMessage(ws, text);
      },
      close(ws) {
        gateway.detachSocket(ws);
      },
    },
  });

  const port = server.port ?? 0;
  const httpUrl = `http://127.0.0.1:${port}`;
  const wsUrl = `ws://127.0.0.1:${port}${cdpPath}`;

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
    revoke(reason = "Token revoked"): void {
      revoked = true;
      gateway.revokeAll(BRIDGE_CLOSED, reason);
    },
    close(): Promise<void> {
      return closeInternal("Bridge closed");
    },
  };
}
