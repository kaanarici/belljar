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
export function commandParams(
  role: ControlRole,
  allowedDownloadDir: string | undefined,
  method: string,
  params: IncomingCdpRequest["params"],
) {
  // Safely clamp client-provided downloadPath (e.g. Playwright's /tmp/playwright-artifacts-*)
  // into the lease's isolated download directory while preserving strict host filesystem custody.
  let effectiveParams = params;
  if (
    role === "owner" &&
    allowedDownloadDir &&
    (method === "Browser.setDownloadBehavior" || method === "Page.setDownloadBehavior") &&
    params
  ) {
    const behavior = typeof params.behavior === "string" ? params.behavior : "";
    if (behavior === "allow" || behavior === "allowAndName" || typeof params.downloadPath === "string") {
      const browserScope = method === "Browser.setDownloadBehavior";
      effectiveParams = {
        ...params,
        // Plain `allow` saves under the suggested name, so a second same-name download overwrites the first.
        // Guid names never collide, and the lease's receipts need the progress events.
        ...(browserScope && behavior === "allow" ? { behavior: "allowAndName" } : {}),
        ...(browserScope ? { eventsEnabled: true } : {}),
        downloadPath: allowedDownloadDir,
      };
    }
  }

  return effectiveParams;
}
