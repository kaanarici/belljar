// SPDX-License-Identifier: Apache-2.0
import { isLoopbackHost } from "@belljar/contracts";
import { assertAllowedRequestOrigin, type DaemonHttpServerOptions } from "./http-request.ts";
import { DaemonHttpError } from "./ops.ts";

export function serveWebhookRoute(
  req: Request,
  options: DaemonHttpServerOptions,
  requestId: string,
  origin: string,
) {
  assertAllowedRequestOrigin(req, origin);
  const actor = options.auth.authenticateRequestActor(req);
  if (!actor) throw new DaemonHttpError(401, "unauthorized", "invalid_api_key");
  // The split-owner front does not observe individual owners' transitions.
  if (options.refuseCreates)
    throw new DaemonHttpError(503, "service_unavailable", "webhook_owner_unavailable");
  return options.manager.webhooks.handle(req, actor.principalId, requestId, ({ hostname, origin }) => {
    if (isLoopbackHost(hostname))
      return actor.allowAnyLoopback || (actor.allowLoopbackOrigins?.has(origin) ?? actor.allowPublicInternet);
    return actor.allowedOrigins?.has(origin) ?? actor.allowPublicInternet;
  });
}
