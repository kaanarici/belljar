// SPDX-License-Identifier: Apache-2.0
// `/v1/leases/:id/secrets`: register, list and delete a lease's secrets. Values are never logged, journaled,
// audited, or echoed in errors; only names and origins leave the vault.
import { debuglog } from "node:util";
import {
  decodeRegisterLeaseSecretRequest,
  isValidSecretName,
  LeaseExpiredError,
  SecretVaultError,
  StaleGenerationError,
  WIRE_LIMITS,
} from "@belljar/contracts";
import { extractBearerToken } from "./auth.ts";
import { badRequest, makeJsonResponse, readBoundedJson, requireIfMatchGeneration } from "./http-request.ts";
import type { DaemonLeaseManager } from "./leases.ts";
import { DaemonHttpError } from "./ops.ts";

/** Maps vault and lease refusals onto wire errors by code only, so no message text (or value) leaks. */
function secretHttpError(error: unknown): unknown {
  if (error instanceof SecretVaultError) {
    return error.code === "secret_limit_exceeded"
      ? new DaemonHttpError(429, "operation_busy", error.code, undefined, { retryable: false })
      : badRequest(error.code);
  }
  if (error instanceof StaleGenerationError) {
    return new DaemonHttpError(409, "stale_generation", "generation_mismatch");
  }
  if (error instanceof LeaseExpiredError) return new DaemonHttpError(410, "lease_expired", "lease_expired");
  return error;
}

/** A full grant and an If-Match on the live generation, checked against the lease as it is now. */
function authorizeWrite(req: Request, leaseId: string, manager: DaemonLeaseManager) {
  const { managed } = manager.access.authorizeLeaseFiles(leaseId, extractBearerToken(req), "full");
  const generation = requireIfMatchGeneration(req);
  if (generation !== manager.generationOf(managed)) {
    throw new DaemonHttpError(409, "stale_generation", "generation_mismatch");
  }
  return managed;
}

function vaultOf(manager: DaemonLeaseManager, managed: ReturnType<typeof authorizeWrite>) {
  const { backend } = manager;
  if (!backend.leaseVault) throw badRequest("tripwire_unavailable");
  return backend.leaseVault(managed.leaseId, manager.generationOf(managed));
}

async function registerSecret(req: Request, leaseId: string, manager: DaemonLeaseManager) {
  authorizeWrite(req, leaseId, manager);
  const decoded = decodeRegisterLeaseSecretRequest(
    await readBoundedJson(req, WIRE_LIMITS.MAX_JSON_INPUT_BYTES),
  );
  if (!decoded.ok) throw badRequest(decoded.reason);
  // Again after the body: a grant revoked or a lease rebound meanwhile must not register.
  const managed = authorizeWrite(req, leaseId, manager);
  const { name, value, ...scope } = decoded.value;
  const control = managed.control as { ensureSecretGuardsArmed?: () => Promise<void> } | undefined;
  const handle = await vaultOf(manager, managed).registerArmed(
    name,
    value,
    { ...scope, principalId: managed.principalId },
    () =>
      control?.ensureSecretGuardsArmed?.().catch((error: unknown) => {
        debuglog("belljar")(
          `lease-secrets: guards failed to arm: ${error instanceof Error ? error.name : ""}`,
        );
        const retry = { retryable: true };
        throw new DaemonHttpError(503, "service_unavailable", "secret_guards_unavailable", 250, retry);
      }),
  );
  manager.audit?.record({
    event: "secret.registered",
    principalId: managed.principalId,
    credentialId: managed.credentialId,
    leaseId,
    resourceId: handle.name,
    outcome: "ok",
    meta: { type: handle.type ?? "literal", origins: handle.allowedOrigins.length },
  });
  return handle;
}

function deleteSecret(req: Request, leaseId: string, encodedName: string, manager: DaemonLeaseManager) {
  const managed = authorizeWrite(req, leaseId, manager);
  const name = URL.canParse(`x:/${encodedName}`) ? decodeURIComponent(encodedName) : "";
  if (!isValidSecretName(name)) throw badRequest("invalid_secret_name");
  const deleted = vaultOf(manager, managed).delete(name);
  if (deleted) {
    manager.audit?.record({
      event: "secret.deleted",
      principalId: managed.principalId,
      credentialId: managed.credentialId,
      leaseId,
      resourceId: name,
      outcome: "ok",
    });
  }
  return { deleted, name };
}

/** Serves `/secrets` and `/secrets/:name` on a lease; `null` for any other sub-path. */
export async function handleLeaseSecretsRoute(
  req: Request,
  subPath: string,
  leaseId: string,
  manager: DaemonLeaseManager,
  requestId: string,
): Promise<Response | null> {
  const [, route, name] = /^\/(secrets)(?:\/(.+))?$/.exec(subPath) ?? [];
  if (!route) return null;
  try {
    if (name === undefined && req.method === "POST") {
      return makeJsonResponse(201, await registerSecret(req, leaseId, manager), requestId);
    }
    if (name === undefined && req.method === "GET") {
      const { managed } = manager.access.authorizeLeaseFiles(leaseId, extractBearerToken(req), "read");
      return makeJsonResponse(200, { secrets: vaultOf(manager, managed).list() }, requestId);
    }
    if (name !== undefined && req.method === "DELETE") {
      return makeJsonResponse(200, deleteSecret(req, leaseId, name, manager), requestId);
    }
  } catch (error) {
    throw secretHttpError(error);
  }
  throw new DaemonHttpError(404, "not_found", "route_not_found");
}
