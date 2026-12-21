// SPDX-License-Identifier: Apache-2.0
// FleetRouter `/v1/workspaces*` and post-close `/v1/leases/:handle/downloads*`, delegating to the shared
// `@belljar/contracts` artifact HTTP & CLI handlers so files outlive both the lease and its daemon.
import { debuglog } from "node:util";
import { ArtifactCli, ArtifactHttp, type ArtifactStore } from "@belljar/contracts";
import type { AuditService } from "@belljar/contracts/audit";
import { extractBearer, makeRouterError } from "./proxy.ts";

const log = debuglog("belljar");

export interface ArtifactRouteOptions {
  /** The store daemons archive into: serves `/v1/workspaces` and downloads after the lease or daemon is gone. */
  artifactStore?: ArtifactStore;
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
        const meta: Record<string, string | number> = {};
        if (info.filename !== undefined) meta.filename = info.filename;
        if (info.bytes !== undefined) meta.bytes = info.bytes;
        if (info.deletedFiles !== undefined) meta.deletedFiles = info.deletedFiles;
        auditService.recordAsync({
          event,
          principalId: info.principalId,
          resourceId: info.workspaceId,
          outcome: "ok",
          ...(Object.keys(meta).length > 0 ? { meta } : {}),
        });
      }
    : undefined;
  return ArtifactHttp.serveWorkspaceRoute(req, path, artifactStore, principalId, requestId, onAudit);
}

/** After forwarding a key-authenticated download read: a gone lease or daemon falls back to the archive. */
export async function archivedFallback(
  forwarded: Response,
  { artifactStore }: ArtifactRouteOptions,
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
      log(`downloads: unreadable 404 body: ${String(error)}`);
    }
  }
  await forwarded.body?.cancel("archived").catch((e: unknown) => log(`downloads: cancel failed: ${e}`));
  return serveArchivedLeaseDownloads(artifactStore, actor.principalId, routed.leaseId, subPath, requestId);
}
