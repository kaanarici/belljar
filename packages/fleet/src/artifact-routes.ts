// SPDX-License-Identifier: Apache-2.0
// FleetRouter `/v1/workspaces*` and post-close `/v1/leases/:handle/{downloads,traces}*`, delegating to the
// shared `@belljar/contracts` artifact HTTP & CLI handlers so files outlive both the lease and its daemon.
import { debuglog } from "node:util";
import { ArtifactCli, ArtifactHttp, type ArtifactStore, HTTP_V1_ROUTES } from "@belljar/contracts";
import type { AuditService } from "@belljar/contracts/audit";
import {
  type ExtensionAuditHook,
  type ExtensionDeniedHook,
  serveExtensionRoute,
} from "@belljar/contracts/extensions";
import { serveArchivedTraces } from "@belljar/contracts/traces";
import type { ResolvedRouterAudit } from "./audit-routes.ts";
import { extractBearer, makeRouterError } from "./proxy.ts";

const log = debuglog("belljar");

export interface ArtifactRouteOptions {
  /** The store daemons archive into: serves `/v1/workspaces` and downloads after the lease or daemon is gone. */
  artifactStore?: ArtifactStore;
  /** Optional audit service for post-close archived trace download events. */
  auditService?: AuditService;
}

export const ROUTER_ARTIFACT_OPTIONS = ArtifactCli.OPTIONS;
export const ROUTER_ARTIFACT_SECRET_FLAGS = ArtifactCli.SECRET_FLAGS;

export function openRouterArtifactStore(
  values: Readonly<Record<string, unknown>>,
  env: Readonly<Record<string, string | undefined>>,
): { ok: true; store?: ArtifactStore } | { ok: false; error: string } {
  return ArtifactCli.open(ArtifactCli.readSettings(values, env), env);
}

/** `GET /downloads` or `GET /downloads/:filename` under a lease. */
export function isLeaseDownloadRead(method: string, subPath: string): boolean {
  return method === "GET" && /^\/downloads(\/[^/]+)?$/.test(subPath);
}

/** `GET /traces` or `GET /traces/:traceId` under a lease. */
export function isLeaseTraceRead(method: string, subPath: string): boolean {
  return method === "GET" && /^\/traces(\/[^/]+)?$/.test(subPath);
}

/** `GET /downloads*` or `GET /traces*` under a lease (eligible for post-close archive fallback). */
export function isLeaseArchivedRead(method: string, subPath: string): boolean {
  return isLeaseDownloadRead(method, subPath) || isLeaseTraceRead(method, subPath);
}

/** Downloads the owning daemon archived when the lease closed; other principals get 404. */
export function serveArchivedLeaseDownloads(
  store: ArtifactStore,
  principalId: string,
  leaseId: string,
  subPath: string,
  requestId: string,
): Promise<Response> {
  if (subPath === "/downloads") {
    return ArtifactHttp.serveArchivedDownloads(store, principalId, leaseId, undefined, requestId);
  }
  let filename: string;
  try {
    filename = decodeURIComponent(subPath.slice("/downloads/".length));
  } catch {
    return Promise.resolve(makeRouterError(400, "bad_request", requestId, { reason: "invalid_filename" }));
  }
  return ArtifactHttp.serveArchivedDownloads(store, principalId, leaseId, filename, requestId);
}

/** Traces the owning daemon archived when the lease closed; other principals get 404. */
export async function serveArchivedLeaseTraces(
  store: ArtifactStore,
  principalId: string,
  leaseId: string,
  subPath: string,
  requestId: string,
  auditService?: AuditService,
): Promise<Response> {
  if (subPath === "/traces") {
    return serveArchivedTraces(store, principalId, leaseId, undefined, requestId);
  }
  let traceId: string;
  try {
    traceId = decodeURIComponent(subPath.slice("/traces/".length));
  } catch {
    return makeRouterError(400, "bad_request", requestId, { reason: "invalid_trace_id" });
  }
  const res = await serveArchivedTraces(store, principalId, leaseId, traceId, requestId);
  if (res.ok && auditService) {
    auditService.recordAsync({
      event: "trace.downloaded",
      principalId,
      leaseId,
      resourceId: traceId,
      outcome: "ok",
      meta: { bytes: Number(res.headers.get("content-length") ?? 0), archived: true },
    });
  }
  return res;
}

/** Dispatches post-close archived lease downloads or traces to the shared artifact store. */
export function serveArchivedLeaseArtifact(
  store: ArtifactStore,
  principalId: string,
  leaseId: string,
  subPath: string,
  requestId: string,
  auditService?: AuditService,
): Promise<Response> {
  return isLeaseTraceRead("GET", subPath)
    ? serveArchivedLeaseTraces(store, principalId, leaseId, subPath, requestId, auditService)
    : serveArchivedLeaseDownloads(store, principalId, leaseId, subPath, requestId);
}

/** `/v1/workspaces/:id`, `/files` and `/files/:filename` for an authenticated principal. */
export function serveFleetWorkspaceRoute(
  req: Request,
  path: string,
  { artifactStore }: ArtifactRouteOptions,
  authenticate: (token: string | undefined) => { readonly principalId: string } | null,
  requestId: string,
  auditService?: AuditService,
): Promise<Response> {
  const principalId = authenticate(extractBearer(req))?.principalId;
  const onAudit: Parameters<typeof ArtifactHttp.serveWorkspaceRoute>[5] = auditService
    ? (event, info) => {
        auditService.recordAsync({
          event,
          principalId: info.principalId,
          resourceId: info.filename ? `${info.workspaceId}/${info.filename}` : info.workspaceId,
          outcome: "ok",
          meta: {
            workspaceId: info.workspaceId,
            ...(info.bytes !== undefined ? { bytes: info.bytes } : {}),
            ...(info.deletedFiles !== undefined ? { deletedFiles: info.deletedFiles } : {}),
          },
        });
      }
    : undefined;
  return ArtifactHttp.serveWorkspaceRoute(req, path, artifactStore, principalId, requestId, onAudit);
}

/** `/v1/extensions` and `/v1/extensions/:id` for an authenticated principal over the shared store. */
export function serveFleetExtensionRoute(
  req: Request,
  path: string,
  { artifactStore }: ArtifactRouteOptions,
  authenticate: (token: string | undefined) => { readonly principalId: string } | null,
  requestId: string,
  audit?: Pick<ResolvedRouterAudit, "service" | "denyAnon">,
): Promise<Response> {
  const actor = authenticate(extractBearer(req));
  const auditService = audit?.service;
  const onAudit: ExtensionAuditHook | undefined = auditService
    ? (event, info) => {
        auditService.recordAsync({
          event,
          principalId: info.principalId,
          resourceId: info.extensionId,
          outcome: "ok",
          meta: {
            extensionId: info.extensionId,
            ...(info.bytes !== undefined ? { bytes: info.bytes } : {}),
            ...(info.sha256 !== undefined ? { sha256: info.sha256 } : {}),
          },
        });
      }
    : undefined;
  const onDenied: ExtensionDeniedHook | undefined = audit
    ? (info) => {
        if (info.status === 401) {
          audit.denyAnon(info.reason, info.code);
          return;
        }
        if (info.principalId) {
          audit.service.recordAsync({
            event: "extension.uploaded",
            principalId: info.principalId,
            ...(info.extensionId ? { resourceId: info.extensionId } : {}),
            outcome: "denied",
            reason: info.reason,
          });
        }
      }
    : undefined;
  return serveExtensionRoute(req, path, artifactStore, actor?.principalId, requestId, onAudit, onDenied);
}

/** Dispatches `/v1/workspaces/*` and `/v1/extensions*` in one place; returns null for other paths. */
export function routeFleetArtifact(
  req: Request,
  path: string,
  options: ArtifactRouteOptions,
  authenticate: (token: string | undefined) => { readonly principalId: string } | null,
  requestId: string,
  audit?: Pick<ResolvedRouterAudit, "service" | "denyAnon">,
): Promise<Response> | null {
  if (path.startsWith(`${HTTP_V1_ROUTES.workspaces}/`)) {
    return serveFleetWorkspaceRoute(req, path, options, authenticate, requestId, audit?.service);
  }
  if (path === HTTP_V1_ROUTES.extensions || path.startsWith(`${HTTP_V1_ROUTES.extensions}/`)) {
    return serveFleetExtensionRoute(req, path, options, authenticate, requestId, audit);
  }
  return null;
}

/** After forwarding a key-authenticated download or trace read: a gone lease or daemon falls back to the archive. */
export async function archivedFallback(
  forwarded: Response,
  { artifactStore, auditService }: ArtifactRouteOptions,
  actor: { readonly principalId: string },
  routed: { readonly leaseId: string },
  subPath: string,
  requestId: string,
): Promise<Response> {
  if (!artifactStore || ![404, 410, 503].includes(forwarded.status)) return forwarded;
  if (forwarded.status === 404) {
    try {
      const body = (await forwarded.clone().json()) as { error?: { reason?: string } } | null;
      if (body?.error?.reason && body.error.reason !== "lease_not_found") return forwarded;
    } catch (error) {
      log(`artifacts: unreadable 404 body: ${String(error)}`);
    }
  }
  await forwarded.body?.cancel("archived").catch((e: unknown) => log(`artifacts: cancel failed: ${e}`));
  return serveArchivedLeaseArtifact(
    artifactStore,
    actor.principalId,
    routed.leaseId,
    subPath,
    requestId,
    auditService,
  );
}
