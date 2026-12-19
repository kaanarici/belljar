// SPDX-License-Identifier: Apache-2.0
// Durable action records outlive their lease: read a step's evidence, or settle a held one with proof.

import type { DaemonAuthStore } from "./auth.ts";
import { assertEffectNames, readEffect, settleEffect } from "./effect-gate.ts";
import { type EffectStore, EffectStoreError } from "./effect-store.ts";
import { assertAllowedRequestOrigin, makeJsonResponse, readBoundedJson } from "./http-request.ts";
import type { DaemonLeaseManager } from "./leases.ts";
import { DaemonHttpError } from "./op-errors.ts";

export { EFFECT_RUN_HEADER } from "./effect-gate.ts";
export const EFFECTS_ROUTE = "/v1/effects/";

const decodeSegments = (path: string): string[] => {
  try {
    return path.slice(EFFECTS_ROUTE.length).split("/").map(decodeURIComponent);
  } catch {
    throw new DaemonHttpError(400, "invalid_argument", "bad_effect_path");
  }
};

export async function serveEffectRoute(
  req: Request,
  path: string,
  auth: DaemonAuthStore,
  manager: DaemonLeaseManager,
  requestId: string,
  serverOrigin: string,
): Promise<Response> {
  assertAllowedRequestOrigin(req, serverOrigin);
  const { status, body } = await route(req, path, auth, manager.access.effectStore, manager.bootId);
  return makeJsonResponse(status, body, requestId);
}

async function route(
  req: Request,
  path: string,
  auth: DaemonAuthStore,
  store: () => EffectStore,
  bootId: string,
): Promise<{ status: number; body: unknown }> {
  const actor = auth.authenticateRequestActor(req);
  if (!actor) throw new DaemonHttpError(401, "unauthorized", "invalid_api_key");
  const [run = "", key, verb, ...extra] = decodeSegments(path);
  if (extra.length > 0) throw new DaemonHttpError(400, "invalid_argument", "bad_effect_path");
  assertEffectNames(run, key);
  try {
    if (req.method === "GET" && verb === undefined) {
      return { status: 200, body: readEffect(store(), actor.principalId, run, key) };
    }
    if (req.method === "POST" && key !== undefined && verb === "settle") {
      const body = (await readBoundedJson(req, 8192)) as { applied?: unknown; proof?: unknown };
      if (typeof body.applied !== "boolean" || typeof body.proof !== "string" || body.proof.length === 0) {
        throw new DaemonHttpError(400, "invalid_argument", "settle_requires_applied_and_proof");
      }
      const writer = { writer: `settle:${actor.keyId}@${bootId}`, inc: 0 };
      const step = await settleEffect(store(), actor.principalId, run, key, body.applied, body.proof, writer);
      return { status: 200, body: step };
    }
  } catch (error) {
    if (error instanceof EffectStoreError) {
      const status = error.code === "invalid_transition" ? 409 : 503;
      throw new DaemonHttpError(
        status,
        status === 409 ? "idempotency_conflict" : "service_unavailable",
        error.message,
      );
    }
    throw error;
  }
  throw new DaemonHttpError(404, "not_found", "effect_route_not_found");
}
