// SPDX-License-Identifier: Apache-2.0
import {
  decodeLabelFilters,
  decodeLabels,
  HTTP_V1_ROUTES,
  hashScopedToken,
  type LeaseSummaryV1,
  type ListLeasesReplyV1,
  readBoundedJson,
  WIRE_LIMITS,
} from "@belljar/contracts";
import type { GraduatedReadTarget } from "./graduated-reads.ts";
import type { AuthenticatedPrincipal } from "./node-client.ts";
import { extractBearer, jsonResponse, makeRouterError, makeUnavailableError } from "./proxy.ts";

export interface DirectoryRouter {
  graduatedReadTargets?(): readonly GraduatedReadTarget[];
  directoryHandle?(node: string, boot: string, id: string, expiry: number): string;
  buildDaemonAuthHeaders(actor: AuthenticatedPrincipal, rawClientBearer?: string): Record<string, string>;
}

export async function listDirectory(
  router: DirectoryRouter,
  req: Request,
  url: URL,
  requestId: string,
  authenticate: (token: string | undefined) => AuthenticatedPrincipal | null,
  fetchFn: typeof fetch,
) {
  const bearer = extractBearer(req);
  const actor = authenticate(bearer);
  if (!actor || !bearer)
    return makeRouterError(401, "unauthorized", requestId, { reason: "invalid_api_key" });
  const filters = decodeLabelFilters(url.searchParams);
  if (!filters.ok) return makeRouterError(400, "bad_request", requestId, { reason: filters.reason });
  const targets = router.graduatedReadTargets?.() ?? [];
  const sign = router.directoryHandle?.bind(router);
  if (!targets.length || !sign) return makeUnavailableError(requestId, { reason: "no_eligible_nodes" });
  const search = new URLSearchParams();
  for (const [k, v] of filters.value) search.append("label", `${k}=${v}`);
  const controller = new AbortController();
  const signal = AbortSignal.any([req.signal, controller.signal, AbortSignal.timeout(5000)]);
  try {
    const results = await Promise.all(
      targets.map(async ({ nodeId, origin }) => {
        const endpoint = `${origin.origin + HTTP_V1_ROUTES.leases}?${search}`;
        const res = await fetchFn(endpoint, {
          headers: router.buildDaemonAuthHeaders(actor, bearer),
          redirect: "error",
          signal,
        });
        const bootId = res.headers.get("x-belljar-boot-id");
        if (!res.ok || !bootId || !res.body) {
          await res.body?.cancel();
          throw new Error("directory_unavailable");
        }
        // An API key can be mapped differently at ingress and on a node. Only aggregate
        // replies bound to the same authenticated principal, even in bearer passthrough mode.
        const scope = res.headers.get("x-belljar-directory-scope");
        const nodeRequestId = res.headers.get("x-request-id");
        if (!scope || !nodeRequestId) {
          await res.body.cancel();
          throw new Error("missing_directory_scope");
        }
        if (scope !== hashScopedToken(JSON.stringify([nodeRequestId, actor.principalId]))) {
          await res.body.cancel();
          return [];
        }
        const parsed = await readBoundedJson(
          new Request(endpoint, { method: "POST", body: res.body, headers: res.headers }),
          WIRE_LIMITS.MAX_JSON_OUTPUT_BYTES,
        );
        if (!parsed.ok) throw new Error(parsed.reason);
        const { leases } = parsed.value as ListLeasesReplyV1;
        return leases.map((row) => {
          const { leaseId, state, generation, createdAtMs, expiresAtMs } = row;
          const labels = decodeLabels(row.labels);
          if (
            typeof leaseId !== "string" ||
            !leaseId ||
            !labels.ok ||
            !Number.isSafeInteger(generation) ||
            !Number.isSafeInteger(createdAtMs) ||
            !Number.isSafeInteger(expiresAtMs) ||
            (state !== "starting" && state !== "active")
          )
            throw new Error("invalid_lease_summary");
          const handle = sign(nodeId, bootId, leaseId, expiresAtMs);
          return { leaseId, handle, state, generation, createdAtMs, expiresAtMs, labels: labels.value };
        });
      }),
    );
    const unique = new Map<string, LeaseSummaryV1>();
    for (const row of results.flat())
      if (row.expiresAtMs > Date.now() && filters.value.every(([k, v]) => row.labels[k] === v))
        unique.set(row.handle, row);
    const leases = [...unique.values()].sort(
      (a, b) => a.leaseId.localeCompare(b.leaseId) || a.handle.localeCompare(b.handle),
    );
    return jsonResponse(200, { leases } satisfies ListLeasesReplyV1, requestId);
  } catch {
    controller.abort();
    return makeUnavailableError(requestId, { reason: "directory_unavailable" });
  }
}
