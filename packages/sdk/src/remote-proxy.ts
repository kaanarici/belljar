// SPDX-License-Identifier: Apache-2.0
import { debuglog } from "node:util";
import {
  formatGenerationEtag,
  HTTP_V1_ROUTES,
  LeaseExpiredError,
  StaleGenerationError,
  type WireErrorBody,
  wireJsonReplacer,
} from "@belljar/contracts";
import type {
  RemoteFetchReply,
  RemoteFetchRequest,
  RotateProxyReply,
  RotateProxyRequest,
} from "@belljar/contracts/proxy";
import { RemoteHttpError } from "./remote-control.ts";

const log = debuglog("belljar");

export interface SendRotateProxyParams {
  readonly baseOrigin: string;
  readonly fetchImpl: typeof globalThis.fetch;
  readonly handle: string;
  readonly leaseId?: string;
  readonly generation: number;
  readonly bearerToken: string;
  readonly request: RotateProxyRequest;
}

export interface SendRemoteFetchParams {
  readonly baseOrigin: string;
  readonly fetchImpl: typeof globalThis.fetch;
  readonly apiKey: string;
  readonly request: RemoteFetchRequest;
  readonly signal?: AbortSignal;
}

async function parseErrorBody(res: Response): Promise<Partial<WireErrorBody> | null> {
  const rawText = await res.text();
  if (!rawText) return null;
  try {
    return JSON.parse(rawText) as Partial<WireErrorBody>;
  } catch (error) {
    log(`remote-proxy: unparsable error body (HTTP ${res.status}): ${String(error)}`);
    return null;
  }
}

function toHttpError(res: Response, body: Partial<WireErrorBody> | null): RemoteHttpError {
  const e = body?.error;
  const retryAfter = Number(res.headers.get("retry-after") ?? Number.NaN);
  const retryAfterMs = e?.retryAfterMs ?? (Number.isFinite(retryAfter) ? retryAfter * 1000 : undefined);
  return new RemoteHttpError({
    status: res.status,
    code: e?.code ?? "internal_error",
    ...(e?.reason ? { reason: e.reason } : {}),
    ...(e?.retryable !== undefined ? { retryable: e.retryable } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    ...(e?.requestId ? { requestId: e.requestId } : {}),
  });
}

export async function sendRotateProxy(p: SendRotateProxyParams): Promise<RotateProxyReply> {
  const res = await p.fetchImpl(`${p.baseOrigin}${HTTP_V1_ROUTES.leaseProxy(p.handle)}`, {
    method: "POST",
    redirect: "error",
    headers: {
      authorization: `Bearer ${p.bearerToken}`,
      "if-match": formatGenerationEtag(p.generation),
      "content-type": "application/json",
    },
    body: JSON.stringify(p.request, wireJsonReplacer),
  });
  if (!res.ok) {
    const body = await parseErrorBody(res);
    const code = body?.error?.code;
    const leaseId = p.leaseId ?? p.handle;
    if (code === "stale_generation") throw new StaleGenerationError(leaseId, p.generation, -1);
    if (code === "lease_expired") throw new LeaseExpiredError(leaseId, Date.now(), body?.error?.reason);
    throw toHttpError(res, body);
  }
  return (await res.json()) as RotateProxyReply;
}

export async function sendRemoteFetch(p: SendRemoteFetchParams): Promise<RemoteFetchReply> {
  const res = await p.fetchImpl(`${p.baseOrigin}${HTTP_V1_ROUTES.fetch}`, {
    method: "POST",
    redirect: "error",
    headers: { authorization: `Bearer ${p.apiKey}`, "content-type": "application/json" },
    ...(p.signal ? { signal: p.signal } : {}),
    body: JSON.stringify(p.request, wireJsonReplacer),
  });
  if (!res.ok) throw toHttpError(res, await parseErrorBody(res));
  return (await res.json()) as RemoteFetchReply;
}
