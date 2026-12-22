// SPDX-License-Identifier: Apache-2.0
import type { BrowserControl, ControlRole } from "@belljar/contracts";
export interface CdpGatewaySocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  getBufferedAmount?(): number;
}

export type CdpGatewayVerifyResult = { ok: true } | { ok: false; closeCode: number; reason: string };

export interface CdpGatewayOptions<S extends CdpGatewaySocket = CdpGatewaySocket> {
  control: BrowserControl;
  leaseId: string;
  generation: number;
  role: ControlRole;
  /** Transport auth recheck, run per socket before every command, event and post-await reply. */
  verifyActive: (socket: S) => CdpGatewayVerifyResult;
  /** Close code when the lease or gateway ends (default `WS_CLOSE_CODES.LEASE_ENDED`). */
  endedCloseCode?: number;
  allowRawRuntimeEnable?: boolean;
  allowedDownloadDir?: string;
  /** Owner sockets write as this driver (a grant id); every socket of one grant shares its turn and revocation. */
  writerId?: string;
  /** The grant that issued `writerId`; a later grant from it may continue a driver interval a lost socket held. */
  writerIssuer?: string;
  maxFrameBytes?: number;
  maxInFlightCommands?: number;
  maxBufferedBytes?: number;
  onAudit?: (event: {
    type: "ws_connected" | "ws_closed" | "cdp_denied";
    method?: string;
    reason?: string;
    atMs: number;
  }) => void;
}

export interface ConnectionState<S extends CdpGatewaySocket> {
  readonly socket: S;
  readonly role: ControlRole;
  flattenedAutoAttach: boolean;
  discoverTargets: boolean;
  readonly notifiedDiscovered: Set<string>;
  readonly notifiedAttached: Set<string>;
  inFlight: number;
  closed: boolean;
  /** Writer turn the socket observed when it connected; its first write claims only that turn. */
  turn: number;
  dropChannel?: () => void;
  /** Ends the use of the lease this socket stands for. */
  readonly dropUse: () => void;
}

export interface IncomingCdpRequest {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  sessionId?: string;
}

export interface CdpGateway<S extends CdpGatewaySocket = CdpGatewaySocket> {
  readonly leaseId: string;
  readonly generation: number;
  readonly role: ControlRole;
  readonly isClosed: boolean;
  readonly activeConnections: number;
  getVersionPayload(publicWsUrl: string): Promise<Record<string, unknown>>;
  getTargetListPayload(publicWsUrl: string): Promise<Array<Record<string, unknown>>>;
  attachSocket(
    socket: S,
    roleOverride?: ControlRole,
  ): { ok: true } | { ok: false; code: number; reason: string };
  handleMessage(socket: S, rawMessage: string): Promise<void>;
  detachSocket(socket: S): void;
  revokeAll(code?: number, reason?: string): void;
  close(code?: number, reason?: string): void;
}

export function parseCommand(
  rawMessage: string,
  reject: (id: number | null, code: number, message: string, sessionId?: string) => void,
) {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawMessage);
  } catch {
    reject(null, -32700, "Parse error");
    return;
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    reject(null, -32600, "Invalid Request: expected JSON object");
    return;
  }

  const msg = parsed as IncomingCdpRequest;
  const id = typeof msg.id === "number" ? msg.id : undefined;
  const method = typeof msg.method === "string" ? msg.method : "";
  const params =
    msg.params && typeof msg.params === "object" && !Array.isArray(msg.params) ? msg.params : undefined;
  const requestedSessionId = typeof msg.sessionId === "string" ? msg.sessionId : undefined;

  if (!method) {
    reject(id ?? null, -32600, "Invalid Request: missing method", requestedSessionId);
    return;
  }

  return { id, method, params, requestedSessionId };
}
/**
 * The command Chrome gets for an owner's download setup. A driver's own path (Playwright's
 * /tmp/playwright-artifacts-*) becomes the lease's download directory. Every way to allow downloads becomes
 * browser-wide `allowAndName` with events: `allow` and the page-level method save under the site's file name, so
 * a second download of that name overwrites the first and a half-written file looks finished.
 */
export function effectiveCommand(
  role: ControlRole,
  allowedDownloadDir: string | undefined,
  method: string,
  params: IncomingCdpRequest["params"],
): { method: string; params: IncomingCdpRequest["params"] } {
  const setsDownloads = method === "Browser.setDownloadBehavior" || method === "Page.setDownloadBehavior";
  if (role !== "owner" || !allowedDownloadDir || !setsDownloads || !params) return { method, params };
  if (params.behavior === "allow" || params.behavior === "allowAndName") {
    return {
      method: "Browser.setDownloadBehavior",
      params: {
        ...params,
        behavior: "allowAndName",
        eventsEnabled: true,
        downloadPath: allowedDownloadDir,
      },
    };
  }
  if (typeof params.downloadPath !== "string") return { method, params };
  return { method, params: { ...params, downloadPath: allowedDownloadDir } };
}
