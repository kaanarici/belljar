// SPDX-License-Identifier: Apache-2.0
// FleetRouter `/v1/audit`, `/v1/audit/export`, admin drain audit wiring, and CLI audit service opening.
import { debuglog } from "node:util";
import {
  type AccessAuditLog,
  type ArtifactStore,
  classifyAnonDenialReason,
  HTTP_V1_ROUTES,
} from "@belljar/contracts";
import {
  AuditCli,
  AuditHttp,
  AuditService,
  type AuditSettings,
  type AuditSqlClient,
  createBridgedAccessAuditLog,
  PostgresAuditStore,
} from "@belljar/contracts/audit";
import type { AuthenticatedPrincipal } from "./node-client.ts";
import { extractBearer, isAllowedRouterOrigin, jsonResponse, makeRouterError } from "./proxy.ts";

export interface RouterAuditOptions {
  /** Optional audit service owning hash-chained event storage, SIEM delivery, and export. */
  auditService?: AuditService;
  /** Optional Postgres client used to back the default `AuditService` when `auditService` is omitted. */
  postgresClient?: AuditSqlClient;
  /** Optional I06 access-denial audit logger (authenticated individual records + 10 s anonymous buckets). */
  auditLog?: AccessAuditLog;
}

export interface AdminVerifier {
  readonly enabled: boolean;
  verify(rawToken: string | undefined): boolean;
}

export interface ResolvedRouterAudit {
  readonly service: AuditService;
  readonly accessLog: AccessAuditLog;
  denyAnon(reason: string, code: string): void;
  serveRoute(
    req: Request,
    url: URL,
    authenticateApiKey: (rawToken: string | undefined) => AuthenticatedPrincipal | null,
    requestId: string,
    publicOrigin?: URL,
  ): Promise<Response>;
  drain(req: Request, router: { setDraining(draining: boolean): void }, requestId: string): Response;
  closeWith(closeRouter: () => Promise<void>): Promise<void>;
}

export function resolveRouterAudit(
  router: { readonly routerId?: string; readonly auditService?: AuditService },
  options: RouterAuditOptions & { artifactStore?: ArtifactStore },
  admin: AdminVerifier = { enabled: false, verify: () => false },
): ResolvedRouterAudit {
  const nodeId = router.routerId ?? "fleet-router";
  let service: AuditService;
  let ownsService = false;
  if (options.auditService) {
    service = options.auditService;
  } else if (router.auditService) {
    service = router.auditService;
  } else {
    const store = options.postgresClient
      ? new PostgresAuditStore({ client: options.postgresClient })
      : undefined;
    service = new AuditService({
      nodeId,
      ...(store ? { store, ownsStore: false } : {}),
      ...(options.artifactStore ? { artifactStore: options.artifactStore } : {}),
    });
    ownsService = true;
  }
  const ownsAccessLog = options.auditLog === undefined;
  const accessLog =
    options.auditLog ??
    createBridgedAccessAuditLog({
      nodeId,
      record: (input) => service.recordAsync(input),
    });
  const resolved: ResolvedRouterAudit = {
    service,
    accessLog,
    denyAnon(reason: string, code: string): void {
      accessLog.recordAnonymousDenial(classifyAnonDenialReason(reason, code));
    },
    serveRoute(req, url, authenticateApiKey, requestId, publicOrigin) {
      return serveFleetAuditRoute(req, url, resolved, admin, authenticateApiKey, requestId, publicOrigin);
    },
    drain(req, target, requestId) {
      return handleAdminDrain(req, admin, target, service, requestId);
    },
    async closeWith(closeRouter: () => Promise<void>): Promise<void> {
      if (ownsAccessLog) accessLog.flush(Date.now(), true);
      try {
        await closeRouter();
      } finally {
        if (ownsService) await service.close();
        else if (service !== router.auditService) await service.flush();
      }
    },
  };
  return resolved;
}

export function isAuditRoute(path: string): boolean {
  return path === HTTP_V1_ROUTES.audit || path === HTTP_V1_ROUTES.auditExport;
}

const log = debuglog("belljar");

export async function serveFleetAuditRoute(
  req: Request,
  url: URL,
  audit: ResolvedRouterAudit,
  admin: AdminVerifier,
  authenticateApiKey: (rawToken: string | undefined) => AuthenticatedPrincipal | null,
  requestId: string,
  publicOrigin?: URL,
): Promise<Response> {
  if (publicOrigin && !isAllowedRouterOrigin(req, publicOrigin)) {
    audit.denyAnon("origin_not_allowed", "forbidden");
    return makeRouterError(403, "forbidden", requestId, { reason: "origin_not_allowed", retryable: false });
  }
  audit.accessLog.flush(Date.now(), false);
  const bearer = extractBearer(req);
  const isAdmin = admin.verify(bearer);
  const actor = authenticateApiKey(bearer);
  const response = await AuditHttp.serveAuditRoute(req, url, {
    service: audit.service,
    principalId: actor?.principalId,
    isAdmin,
    adminConfigured: admin.enabled,
    requestId,
  });
  if (response.status === 401 || response.status === 403) {
    const body = (await response
      .clone()
      .json()
      .catch((error: unknown) => {
        log(`fleet audit: unreadable error body (${response.status}): ${String(error)}`);
        return undefined;
      })) as { error?: { code?: string; reason?: string } } | undefined;
    const code = body?.error?.code ?? (response.status === 401 ? "unauthorized" : "forbidden");
    const reason = body?.error?.reason ?? (bearer ? "invalid_api_key" : "missing_credentials");
    if (actor) {
      audit.accessLog.recordAuthenticatedDenial({
        principalId: actor.principalId,
        ...(actor.credentialId ? { credentialId: actor.credentialId } : {}),
        op: `${req.method} ${url.pathname}`,
        code,
        reason,
        status: response.status,
      });
    } else {
      audit.denyAnon(bearer ? reason : "missing_credentials", code);
    }
  }
  return response;
}

export function handleAdminDrain(
  req: Request,
  admin: AdminVerifier,
  router: { setDraining(draining: boolean): void },
  auditService: AuditService,
  requestId: string,
): Response {
  if (!admin.enabled) {
    return makeRouterError(403, "forbidden", requestId, { reason: "admin_drain_disabled" });
  }
  if (!admin.verify(extractBearer(req))) {
    return makeRouterError(401, "unauthorized", requestId, { reason: "invalid_admin_credential" });
  }
  router.setDraining(true);
  auditService.recordAsync({ event: "admin.drain", principalId: null, outcome: "ok" });
  return jsonResponse(202, { ok: true, state: "draining" }, requestId);
}

/**
 * Opens the CLI-configured `AuditService`. When Postgres is configured and `--audit-db` is not
 * explicitly set, backs the service with `PostgresAuditStore` sharing the router's Postgres client.
 */
export async function openRouterAuditService(
  values: Readonly<Record<string, unknown>>,
  env: Readonly<Record<string, string | undefined>>,
  ctx: {
    nodeId: string;
    artifactStore?: ArtifactStore;
    allowLoopbackWebhooks?: boolean;
    postgresClient?: AuditSqlClient;
  },
): Promise<{ ok: true; service: AuditService } | { ok: false; error: string }> {
  const settings: AuditSettings = AuditCli.readSettings(values, env);
  const pgStore =
    ctx.postgresClient && !settings["audit-db"]
      ? new PostgresAuditStore({ client: ctx.postgresClient })
      : undefined;
  return AuditCli.openService(settings, env, {
    nodeId: ctx.nodeId,
    ...(ctx.artifactStore ? { artifactStore: ctx.artifactStore } : {}),
    ...(ctx.allowLoopbackWebhooks ? { allowLoopbackWebhooks: true } : {}),
    ...(pgStore ? { store: pgStore, ownsStore: false } : {}),
  });
}
