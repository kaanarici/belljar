// SPDX-License-Identifier: Apache-2.0
// `/v1/leases/:id/secrets`: register, list, and delete lease-scoped secrets. Values are never logged,
// journaled, audited, or echoed in errors; only handles (name, origins, inject metadata) leave the vault.
import { debuglog } from "node:util";
import {
  LeaseExpiredError,
  type SecretHandle,
  SecretVaultError,
  StaleGenerationError,
  WIRE_LIMITS,
} from "@belljar/contracts";
import { decodeRegisterLeaseSecretRequest, isValidSecretName } from "@belljar/contracts/secrets";
import { extractBearerToken } from "./auth.ts";
import { badRequest, makeJsonResponse, readBoundedJson, requireIfMatchGeneration } from "./http-request.ts";
import type { DaemonLeaseSecretsBackend, ManagedLease } from "./lease-model.ts";
import type { DaemonLeaseManager } from "./leases.ts";
import { DaemonHttpError } from "./ops.ts";

const SECRETS_PATH = "/secrets";

/** Maps vault and lease refusals onto wire errors by code only, so no message text (or value) leaks. */
export function secretHttpError(error: unknown): unknown {
  if (error instanceof SecretVaultError) {
    return error.code === "secret_limit_exceeded"
      ? new DaemonHttpError(429, "operation_busy", error.code, undefined, { retryable: false })
      : new DaemonHttpError(400, "bad_request", error.code);
  }
  if (error instanceof StaleGenerationError) {
    return new DaemonHttpError(409, "stale_generation", "generation_mismatch");
  }
  if (error instanceof LeaseExpiredError) return new DaemonHttpError(410, "lease_expired", "lease_expired");
  return error;
}

function backendOf(manager: DaemonLeaseManager): DaemonLeaseSecretsBackend {
  const secrets = manager.backend.leaseSecrets;
  if (!secrets) throw badRequest("tripwire_unavailable");
  return secrets;
}

/** Full grant, If-Match on the live generation, and a backend that can hold lease secrets. */
function authorizeWrite(req: Request, leaseId: string, manager: DaemonLeaseManager) {
  const bearer = extractBearerToken(req);
  const { managed } = manager.access.authorizeLeaseFiles(leaseId, bearer, "full");
  const generation = requireIfMatchGeneration(req);
  if (generation !== manager.generationOf(managed)) {
    throw new DaemonHttpError(409, "stale_generation", "generation_mismatch");
  }
  return { bearer, managed, generation, secrets: backendOf(manager) };
}

function run<T>(fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    throw secretHttpError(error);
  }
}

/** Arms Fetch and socket guards before the caller is told the secret is live; rolls back cleanly if they fail. */
async function armGuards(managed: ManagedLease, commit: () => void, rollback: () => void): Promise<void> {
  const control = managed.control as { ensureSecretGuardsArmed?: () => Promise<void> } | undefined;
  try {
    await control?.ensureSecretGuardsArmed?.();
    commit();
  } catch (error) {
    debuglog("belljar")(
      `lease-secrets: guards failed to arm: ${error instanceof Error ? error.name : "error"}`,
    );
    try {
      rollback();
    } catch (rollbackError) {
      debuglog("belljar")(
        `lease-secrets: rollback failed: ${rollbackError instanceof Error ? rollbackError.name : "error"}`,
      );
    }
    throw new DaemonHttpError(503, "service_unavailable", "secret_guards_unavailable", 250, {
      retryable: true,
    });
  }
}

async function registerSecret(
  req: Request,
  leaseId: string,
  manager: DaemonLeaseManager,
  requestId: string,
): Promise<Response> {
  const { bearer, managed, generation, secrets } = authorizeWrite(req, leaseId, manager);
  const decoded = decodeRegisterLeaseSecretRequest(
    await readBoundedJson(req, WIRE_LIMITS.MAX_JSON_INPUT_BYTES),
  );
  if (!decoded.ok) throw badRequest(decoded.reason);
  // Re-verify after the async body read so a revoked grant or a rebound lease cannot register.
  const rechecked = manager.access.authorizeLeaseFiles(leaseId, bearer, "full");
  if (generation !== manager.generationOf(rechecked.managed)) {
    throw new DaemonHttpError(409, "stale_generation", "generation_mismatch");
  }
  const tx = run(() =>
    secrets.registerWithRestore
      ? secrets.registerWithRestore(leaseId, generation, decoded.value, managed.principalId)
      : (() => {
          const handle = secrets.register(leaseId, generation, decoded.value, managed.principalId);
          return {
            handle,
            commit: () => {},
            rollback: () => {
              secrets.delete(leaseId, generation, handle.name);
            },
          };
        })(),
  );
  const handle: SecretHandle = tx.handle;
  await armGuards(rechecked.managed, tx.commit, tx.rollback);
  manager.audit?.record({
    event: "secret.registered",
    principalId: managed.principalId,
    credentialId: managed.credentialId,
    leaseId,
    resourceId: handle.name,
    outcome: "ok",
    meta: {
      type: handle.type ?? "literal",
      origins: handle.allowedOrigins.length,
      blindOnly: handle.blindOnly === true,
    },
  });
  return makeJsonResponse(201, handle, requestId);
}

function deleteSecret(
  req: Request,
  leaseId: string,
  subPath: string,
  manager: DaemonLeaseManager,
  requestId: string,
) {
  const { managed, generation, secrets } = authorizeWrite(req, leaseId, manager);
  let name: string;
  try {
    name = decodeURIComponent(subPath.slice(SECRETS_PATH.length + 1));
  } catch {
    throw badRequest("invalid_secret_name");
  }
  if (name.includes("/") || !isValidSecretName(name)) throw badRequest("invalid_secret_name");
  const deleted = run(() => secrets.delete(leaseId, generation, name));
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
  return makeJsonResponse(200, { deleted, name }, requestId);
}

/** Serves `/secrets` and `/secrets/:name` on a lease; `null` for any other sub-path. */
export async function handleLeaseSecretsRoute(
  req: Request,
  subPath: string,
  leaseId: string,
  manager: DaemonLeaseManager,
  requestId: string,
): Promise<Response | null> {
  if (subPath === SECRETS_PATH) {
    if (req.method === "POST") return await registerSecret(req, leaseId, manager, requestId);
    if (req.method === "GET") {
      const { managed } = manager.access.authorizeLeaseFiles(leaseId, extractBearerToken(req), "read");
      const secrets = backendOf(manager);
      const list = run(() => secrets.list(leaseId, manager.generationOf(managed)));
      return makeJsonResponse(200, { secrets: list }, requestId);
    }
  } else if (subPath.startsWith(`${SECRETS_PATH}/`)) {
    if (req.method === "DELETE") return deleteSecret(req, leaseId, subPath, manager, requestId);
  } else {
    return null;
  }
  throw new DaemonHttpError(404, "not_found", "route_not_found");
}
