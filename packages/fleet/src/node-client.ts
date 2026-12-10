// SPDX-License-Identifier: Apache-2.0
import {
  type CreateLease,
  type CreateReply,
  formatGenerationEtag,
  HTTP_V1_ROUTES,
  ROUTER_PRINCIPAL_HEADER,
  signRouterPrincipalAssertion,
  type WireErrorBody,
  type WireErrorCode,
} from "@belljar/contracts";
import type { PlacementAttempt } from "./intent-rules.ts";
import type { FleetNodeConfig, NodePlacementPool } from "./placement.ts";

export interface AuthenticatedPrincipal {
  readonly principalId: string;
  readonly credentialId: string;
}

export type PlaceResult =
  | { ok: true; status: 201 | 202; reply: CreateReply }
  | {
      ok: false;
      status: 400 | 401 | 403 | 409 | 410 | 429 | 503;
      code: WireErrorCode;
      reason?: string;
      retryAfterMs?: number;
    };

export type NodeCreateOutcome =
  | { kind: "accepted"; status: 201 | 202; reply: CreateReply }
  | { kind: "refused"; reason: string; retryAfterMs: number }
  | { kind: "lost" }
  | { kind: "client_error"; status: number; body: WireErrorBody | null }
  | { kind: "uncertain" };

export function isLoopbackNodeOrigin(origin: string | URL): boolean {
  const parsed = origin instanceof URL ? origin : new URL(origin);
  const host = parsed.hostname.toLowerCase();
  if (host === "localhost" || host === "::1" || host === "[::1]" || host === "127.0.0.1") {
    return true;
  }
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

export function assertNodeTransportSecurity(
  nodes: readonly FleetNodeConfig[],
  allowInsecureNodeTransport = false,
): void {
  for (const node of nodes) {
    const parsed = new URL(node.origin);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      throw new Error(
        `Unsupported node origin protocol "${parsed.protocol}" for node "${node.nodeId}" (expected https: or loopback http:)`,
      );
    }
    if (parsed.protocol === "http:" && !isLoopbackNodeOrigin(parsed) && !allowInsecureNodeTransport) {
      throw new Error(
        `Refusing plaintext non-loopback http:// node "${node.nodeId}" (${parsed.origin}). ` +
          "Use https:// (or a WireGuard/TLS tunnel) or explicitly pass --insecure-node-transport / allowInsecureNodeTransport: true.",
      );
    }
  }
}

/** Maps a daemon 4xx onto the router's narrower public status set. */
export function mapClientError(status: number, body: WireErrorBody | null): PlaceResult {
  const mappedStatus: 400 | 401 | 403 | 409 | 410 | 503 =
    status === 400 || status === 401 || status === 403 || status === 409 || status === 410 ? status : 503;
  return {
    ok: false,
    status: mappedStatus,
    code: body?.error?.code ?? "bad_request",
    ...(body?.error?.reason ? { reason: body.error.reason } : {}),
  };
}

export interface NodeClientOptions {
  readonly pool: NodePlacementPool;
  readonly fetch: typeof globalThis.fetch;
  readonly createTimeoutMs: number;
  /** Service token for HMAC-signed `X-Belljar-Principal` assertions instead of forwarding client API keys. */
  readonly nodeServiceToken?: string;
}

/** Router → daemon calls: create forwarding with breaker accounting, orphan reaping, and auth headers. */
export class NodeClient {
  constructor(private readonly options: NodeClientOptions) {}

  authHeaders(actor: AuthenticatedPrincipal, rawClientBearer?: string): Record<string, string> {
    const token = this.options.nodeServiceToken;
    if (token) {
      return {
        authorization: `Bearer ${token}`,
        [ROUTER_PRINCIPAL_HEADER]: signRouterPrincipalAssertion(token, {
          principalId: actor.principalId,
          credentialId: actor.credentialId,
        }),
      };
    }
    return rawClientBearer ? { authorization: `Bearer ${rawClientBearer}` } : {};
  }

  async sendCreate(params: {
    origin: URL;
    attempt: PlacementAttempt;
    actor: AuthenticatedPrincipal;
    bearerToken: string;
    spec: CreateLease;
    waitMs: number;
  }): Promise<NodeCreateOutcome> {
    const { pool } = this.options;
    const nodeId = params.attempt.nodeId;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), this.options.createTimeoutMs);
    timer.unref?.();
    try {
      const res = await this.options.fetch(
        `${params.origin.origin}${HTTP_V1_ROUTES.leases}?waitMs=${params.waitMs}`,
        {
          method: "POST",
          headers: {
            ...this.authHeaders(params.actor, params.bearerToken),
            "content-type": "application/json",
            "idempotency-key": params.attempt.attemptId,
          },
          body: JSON.stringify(params.spec),
          redirect: "error",
          signal: ac.signal,
        },
      );

      const text = await res.text();
      let parsed: unknown = null;
      if (text.length > 0) {
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = null;
        }
      }

      if (res.status === 201 || res.status === 202) {
        pool.recordTransportSuccess(nodeId);
        return { kind: "accepted", status: res.status, reply: parsed as CreateReply };
      }

      const errBody = parsed as WireErrorBody | null;
      if (res.status === 429 && errBody?.error?.code === "capacity_refused") {
        // Honest 429 capacity_refused never trips the placement breaker.
        pool.recordTransportSuccess(nodeId);
        const retryHeader = res.headers.get("retry-after");
        const retryAfterMs =
          errBody.error.retryAfterMs ??
          (retryHeader && Number.isFinite(Number(retryHeader)) ? Number(retryHeader) * 1000 : 1_000);
        return {
          kind: "refused",
          reason: errBody.error.reason ?? "capacity_refused",
          retryAfterMs: Math.max(1_000, retryAfterMs),
        };
      }

      if (res.status === 410 && errBody?.error?.code === "lease_lost") {
        pool.recordTransportSuccess(nodeId);
        return { kind: "lost" };
      }

      if (res.status >= 400 && res.status < 500) {
        pool.recordTransportSuccess(nodeId);
        return { kind: "client_error", status: res.status, body: errBody };
      }

      pool.recordTransportFailure(nodeId);
      return { kind: "uncertain" };
    } catch {
      pool.recordTransportFailure(nodeId);
      return { kind: "uncertain" };
    } finally {
      clearTimeout(timer);
    }
  }

  /** Best-effort DELETE of a lease the router created but lost the intent race for; never throws. */
  async reapOrphanedLease(params: {
    origin: URL;
    leaseId: string;
    generation: number;
    actor: AuthenticatedPrincipal;
    bearerToken: string;
  }): Promise<void> {
    const fetchFn = this.options.fetch;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), Math.min(this.options.createTimeoutMs, 5_000));
    timer.unref?.();
    try {
      const authHeaders = this.authHeaders(params.actor, params.bearerToken);
      const leaseUrl = `${params.origin.origin}${HTTP_V1_ROUTES.lease(params.leaseId)}`;
      const deleteWithGeneration = (generation: number): Promise<Response> =>
        fetchFn(leaseUrl, {
          method: "DELETE",
          headers: { ...authHeaders, "if-match": formatGenerationEtag(generation) },
          redirect: "error",
          signal: ac.signal,
        });

      const initialRes = await deleteWithGeneration(params.generation);
      await initialRes.body?.cancel().catch(() => {});
      if (initialRes.status !== 409) return;
      const statusRes = await fetchFn(leaseUrl, {
        method: "GET",
        headers: authHeaders,
        redirect: "error",
        signal: ac.signal,
      });
      if (!statusRes.ok) {
        await statusRes.body?.cancel().catch(() => {});
        return;
      }
      const parsed = (await statusRes.json().catch(() => null)) as { generation?: unknown } | null;
      const currentGen =
        parsed && typeof parsed.generation === "number" && Number.isSafeInteger(parsed.generation)
          ? parsed.generation
          : null;
      if (currentGen !== null && currentGen !== params.generation) {
        const retryRes = await deleteWithGeneration(currentGen);
        await retryRes.body?.cancel().catch(() => {});
      }
    } catch {
      // Best-effort orphan cleanup; never mask the caller's 503 placement_unknown error.
    } finally {
      clearTimeout(timer);
    }
  }
}
