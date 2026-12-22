// SPDX-License-Identifier: Apache-2.0

import { debuglog } from "node:util";
import {
  CATALOG_VERSION_HEADER,
  decodeControlRequest,
  decodeRetirementReason,
  MAX_JSON_UPLOAD_BODY_BYTES,
  type RetirementReceipt,
  UPLOAD_FILENAME_HEADER,
  WIRE_LIMITS,
} from "@belljar/contracts";
import type { Server } from "bun";
import { extractBearerToken } from "./auth.ts";
import { handleCdpRoute } from "./cdp-route.ts";
import type { DaemonWsData } from "./daemon-sockets.ts";
import { EFFECT_RUN_HEADER } from "./effect-route.ts";
import {
  assertAllowedRequestOrigin,
  badRequest,
  type DaemonHttpServerOptions,
  decodeLeaseIdSegment,
  decodeOpsBodyWithVersion,
  decodeProfileRequest,
  decodeStrictBody,
  makeErrorResponse,
  makeJsonResponse,
  parseBoundedWaitMs,
  readBoundedJson,
  requireBearer,
  requireIfMatchGeneration,
  type WsOrigin,
} from "./http-request.ts";
import { fileResponse, listStagedUploads, serveArchivedDownloads } from "./lease-artifacts.ts";
import { listLeaseDownloads, resolveLeaseDownload } from "./lease-files.ts";
import { handleLeaseSecretsRoute } from "./lease-secrets.ts";
import { handleLeaseTracesRoute } from "./lease-traces.ts";
import type { DaemonLeaseManager } from "./leases.ts";
import { handleLiveRoute } from "./live-route.ts";
import { DaemonHttpError } from "./ops.ts";
import { handleLeaseProxyRotate } from "./proxy-route.ts";

interface AgentOwners {
  readonly active: number;
  readonly maxOwners: number;
  terminal(leaseId: string, principalId?: string): RetirementReceipt | undefined;
}

export const agentOwners = new WeakMap<DaemonLeaseManager, AgentOwners>();

export async function serveLeaseRequest(
  req: Request,
  srv: Server<DaemonWsData>,
  url: URL,
  { manager, auth, auditLog }: DaemonHttpServerOptions,
  requestId: string,
  origin: string,
  toPublicWsOrigin: WsOrigin,
) {
  assertAllowedRequestOrigin(req, origin);
  const path = url.pathname;
  const leaseMatch = path.match(/^\/v1\/leases\/([^/]+)(\/.*)?$/);
  if (!leaseMatch?.[1]) throw new DaemonHttpError(404, "not_found", "route_not_found");
  const leaseId = decodeLeaseIdSegment(leaseMatch[1]);
  if (!leaseId) throw badRequest("invalid_lease_id");
  const subPath = leaseMatch[2] ?? "";

  if (req.method === "GET" && subPath === "") {
    const token = requireBearer(req, "missing_credentials");
    const apiKey = auth.authenticateRequestActor(req);
    const grant = apiKey
      ? undefined
      : manager.access.verifyGrant(token, leaseId, [
          "owner_bootstrap",
          "session",
          "cdp_owner",
          "cdp_observer",
        ]);
    const waitMs = parseBoundedWaitMs(url.searchParams.get("waitMs"), 0, WIRE_LIMITS.MAX_GET_WAIT_MS);
    const includeOwner = url.searchParams.get("include") === "owner";
    const retirement = agentOwners.get(manager)?.terminal(leaseId, apiKey?.principalId);
    if (retirement) {
      return makeJsonResponse(
        200,
        {
          leaseId,
          generation: retirement.generation,
          state: "reaped",
          deadlineMs: retirement.reapedAtMs,
          retirement,
        },
        requestId,
      );
    }
    const statusObj = await manager.access.getLeaseStatus({
      leaseId,
      ...(apiKey ? { apiKey } : {}),
      ...(grant ? { grant } : {}),
      waitMs,
      includeOwner,
      signal: req.signal,
    });
    return makeJsonResponse(200, statusObj, requestId);
  }

  if (req.method === "DELETE" && subPath === "") {
    const actor = auth.authenticateRequestActor(req);
    if (!actor) throw new DaemonHttpError(401, "unauthorized", "invalid_api_key");
    const generation = requireIfMatchGeneration(req);
    const reasonRes = decodeRetirementReason(url.searchParams.get("reason"));
    if (!reasonRes.ok) throw badRequest(reasonRes.reason);
    const syncRaw = url.searchParams.get("sync");
    const sync = syncRaw === "1" || syncRaw === "true";
    const retirement = agentOwners.get(manager)?.terminal(leaseId, actor.principalId);
    if (retirement) {
      if (generation !== retirement.generation)
        throw new DaemonHttpError(409, "stale_generation", "generation_mismatch");
      return makeJsonResponse(200, { ...retirement, idempotentReplay: true }, requestId);
    }
    const receipt = await manager.deleteLease({
      leaseId,
      generation,
      actor,
      reason: reasonRes.value,
      ...(sync ? { sync: true } : {}),
    });
    return makeJsonResponse(200, receipt, requestId);
  }

  if (req.method === "POST" && subPath === "/control") {
    const grant = manager.access.verifyGrant(extractBearerToken(req), leaseId, [
      "owner_bootstrap",
      "session",
    ]);
    const generation = requireIfMatchGeneration(req);
    const decoded = decodeControlRequest(await readBoundedJson(req, WIRE_LIMITS.MAX_JSON_INPUT_BYTES));
    if (!decoded.ok) throw badRequest(decoded.reason);
    const idempotencyKey = req.headers.get("idempotency-key")?.trim() || undefined;
    const result = await manager.access.handleControl({
      leaseId,
      generation,
      grant,
      request: decoded.value,
      publicOrigin: origin,
      ...(idempotencyKey ? { idempotencyKey } : {}),
    });
    if (result.status === 204) {
      return new Response(null, {
        status: 204,
        headers: { "x-request-id": requestId, "cache-control": "no-store" },
      });
    }
    return makeJsonResponse(result.status, result.reply, requestId);
  }

  if (req.method === "POST" && subPath === "/ops") {
    const token = requireBearer(req);
    const grant = manager.access.verifyGrant(token, leaseId, ["session"]);
    const generation = requireIfMatchGeneration(req);
    const rawBody = await readBoundedJson(req, WIRE_LIMITS.MAX_JSON_INPUT_BYTES);
    const { request, negotiatedVersion } = decodeOpsBodyWithVersion(req, rawBody);
    const idempotencyKey = req.headers.get("idempotency-key")?.trim() || undefined;
    const omitState = req.headers.get("x-belljar-state") === "none";
    const effectRun = req.headers.get(EFFECT_RUN_HEADER)?.trim() || undefined;
    const reply = await manager.access.dispatchOp({
      leaseId,
      generation,
      rawToken: token,
      request,
      ...(idempotencyKey ? { idempotencyKey } : {}),
      ...(negotiatedVersion ? { clientVersion: negotiatedVersion } : {}),
      ...(omitState ? { omitState: true } : {}),
      ...(auditLog ? { auditLog } : {}),
      ...(effectRun ? { effectRun } : {}),
    });
    return makeJsonResponse(200, reply, requestId, {
      ...(negotiatedVersion ? { [CATALOG_VERSION_HEADER]: negotiatedVersion } : {}),
      ...manager.webhooks.handoff(grant.principalId, leaseId, request.op, reply),
    });
  }

  if (req.method === "GET" && /^\/(downloads(\/[^/]+)?|uploads)$/.test(subPath)) {
    return serveLeaseFileReads(req, manager, auth, leaseId, subPath, requestId);
  }

  // Traces sit beside the file reads so an API key still reads them once the lease is gone.
  const traces = await handleLeaseTracesRoute(req, subPath, leaseId, manager, requestId, auth);
  if (traces) return traces;

  return serveLeaseResource(req, srv, url, leaseId, subPath, origin, manager, requestId, toPublicWsOrigin);
}

/**
 * Downloads and staged uploads: a session grant reads the live lease; an API key reads its principal's
 * live lease, then the downloads archived when the lease closed.
 */
async function serveLeaseFileReads(
  req: Request,
  manager: DaemonLeaseManager,
  auth: DaemonHttpServerOptions["auth"],
  leaseId: string,
  subPath: string,
  requestId: string,
): Promise<Response> {
  let filename: string | undefined;
  try {
    const rest = subPath.startsWith("/downloads/") ? subPath.slice("/downloads/".length) : undefined;
    filename = rest === undefined ? undefined : decodeURIComponent(rest);
  } catch {
    throw badRequest("invalid_filename");
  }
  const token = extractBearerToken(req);
  const actor = token?.startsWith("belljar_g1_") ? undefined : auth.authenticateRequestActor(req);
  if (!token?.startsWith("belljar_g1_") && !actor) {
    throw new DaemonHttpError(401, "unauthorized", "invalid_api_key");
  }
  const live = actor
    ? manager.access.ownedLeaseFiles(leaseId, actor.principalId)
    : manager.access.authorizeLeaseFiles(leaseId, token, "read");
  if (live && subPath === "/uploads") {
    return makeJsonResponse(200, { uploads: listStagedUploads(live.managed, live.runtime) }, requestId);
  }
  if (live && filename === undefined) {
    return makeJsonResponse(
      200,
      { downloads: await listLeaseDownloads(live.managed, live.runtime) },
      requestId,
    );
  }
  if (live && filename !== undefined) {
    const file = resolveLeaseDownload(live.managed, live.runtime, filename);
    const meta = { bytes: file.bytes };
    manager.audit?.resource("file.downloaded", live.managed.principalId, file.filename, { leaseId, meta });
    return fileResponse(Bun.file(file.path), file, requestId);
  }
  const store = manager.artifactStore;
  if (!actor || !store || subPath === "/uploads")
    throw new DaemonHttpError(404, "not_found", "lease_not_found");
  const archived = await serveArchivedDownloads(store, actor.principalId, leaseId, filename, requestId);
  if (filename !== undefined && archived.ok) {
    const meta = { bytes: Number(archived.headers.get("content-length") ?? 0) };
    manager.audit?.resource("file.downloaded", actor.principalId, filename, { leaseId, meta });
  }
  return archived;
}
/**
 * `application/octet-stream` streams up to `MAX_UPLOAD_BYTES`, named by `?filename=` or a percent-encoded
 * `x-belljar-filename` header; a JSON `{ filename, contentBase64 }` body is the legacy 10 MiB form.
 */
async function receiveUpload(req: Request, url: URL, leaseId: string, manager: DaemonLeaseManager) {
  const token = extractBearerToken(req);
  try {
    manager.access.authorizeLeaseFiles(leaseId, token, "full");
    const type = (req.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase();
    if (type !== "application/octet-stream") {
      const body = decodeStrictBody(await readBoundedJson(req, MAX_JSON_UPLOAD_BODY_BYTES), [
        "filename",
        "contentBase64",
      ]);
      if (typeof body.filename !== "string") throw badRequest("invalid_filename");
      if (typeof body.contentBase64 !== "string") throw badRequest("invalid_base64");
      return await manager.access.writeUpload(leaseId, token, body.filename, body.contentBase64);
    }
    const header = req.headers.get(UPLOAD_FILENAME_HEADER);
    let filename = url.searchParams.get("filename") ?? "";
    if (header !== null && !url.searchParams.has("filename")) {
      try {
        filename = decodeURIComponent(header);
      } catch {
        throw badRequest("invalid_filename");
      }
    }
    const length = req.headers.get("content-length");
    const declaredBytes = length !== null && /^\d+$/.test(length) ? Number(length) : undefined;
    return await manager.access.writeUpload(leaseId, token, filename, { body: req.body, declaredBytes });
  } catch (error) {
    // The client went away mid-body: nothing was kept, and there is no one to answer.
    if (req.signal.aborted || (error instanceof Error && error.name === "AbortError")) {
      throw badRequest("upload_aborted");
    }
    // Refused before (or while) reading: release the rest of the body instead of draining it.
    await req.body
      ?.cancel("upload_refused")
      .catch((e: unknown) => debuglog("belljar")(`upload: body cancel failed: ${String(e)}`));
    throw error;
  }
}

async function serveLeaseResource(
  req: Request,
  srv: Server<DaemonWsData>,
  url: URL,
  leaseId: string,
  subPath: string,
  serverOrigin: string,
  manager: DaemonLeaseManager,
  requestId: string,
  toPublicWsOrigin: WsOrigin,
) {
  // 8. Lease-scoped files: uploads and encrypted profile save (full); reads are served above
  if (req.method === "POST" && subPath === "/uploads") {
    return makeJsonResponse(201, await receiveUpload(req, url, leaseId, manager), requestId);
  }
  if (req.method === "POST" && subPath === "/profile/save") {
    const token = extractBearerToken(req);
    const body = decodeStrictBody(await readBoundedJson(req, WIRE_LIMITS.MAX_JSON_INPUT_BYTES), [
      "profileId",
      "allowedOrigins",
      "expectedVersion",
      "includeFingerprint",
    ]);
    const { expectedVersion, includeFingerprint } = body;
    if (
      expectedVersion !== undefined &&
      (typeof expectedVersion !== "number" || !Number.isSafeInteger(expectedVersion) || expectedVersion < 0)
    ) {
      throw badRequest("invalid_expectedVersion");
    }
    if (includeFingerprint !== undefined && typeof includeFingerprint !== "boolean") {
      throw badRequest("invalid_includeFingerprint");
    }
    const metadata = await manager.access.saveProfile(leaseId, token, {
      ...decodeProfileRequest(body.profileId, body.allowedOrigins),
      ...(expectedVersion !== undefined ? { expectedVersion } : {}),
      ...(includeFingerprint !== undefined ? { includeFingerprint } : {}),
    });
    return makeJsonResponse(200, metadata, requestId);
  }

  const secrets = await handleLeaseSecretsRoute(req, subPath, leaseId, manager, requestId);
  if (secrets) return secrets;

  if (req.method === "POST" && subPath === "/proxy") {
    return await handleLeaseProxyRotate(req, leaseId, manager, requestId);
  }

  // 9. Embeddable live view: page, SSE frames, single frame, interactive input
  if (subPath === "/live" || subPath.startsWith("/live/")) {
    return await handleLiveRoute(req, subPath, leaseId, manager, requestId);
  }

  // 10. CDP Discovery & WebSocket Upgrade (shared discovery normalizer + loopback tickets)
  const serverHost = new URL(serverOrigin).hostname;
  const cdp = await handleCdpRoute(
    req,
    srv,
    url,
    leaseId,
    subPath,
    serverHost,
    manager,
    requestId,
    toPublicWsOrigin,
  );
  if (cdp !== null) return cdp;

  return makeErrorResponse(404, "not_found", requestId, { reason: "route_not_found" });
}
