import {
  CATALOG_VERSION,
  CATALOG_VERSION_HEADER,
  formatGenerationEtag,
  HTTP_V1_ROUTES,
  type OpMap,
  type OpName,
  type OpReply,
  type WireErrorBody,
} from "@belljar/contracts";
import * as Browse from "./browse-state.ts";
export function wireExit({ status, error }: WireFailure): number {
  const code = error?.error?.code;
  if (code === "action_unknown_after_dispatch" || code === "placement_unknown") return Browse.EXIT_AMBIGUOUS;
  if (status === 410 || code === "stale_generation" || code === "lease_expired" || code === "lease_lost")
    return Browse.EXIT_STALE_OR_EXPIRED;
  if (status === 401 || status === 403 || status === 429 || code === "capacity_refused")
    return Browse.EXIT_UNAUTHORIZED_OR_REFUSED;
  return Browse.EXIT_ERROR;
}

export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export type WireFailure = { ok: false; status: number; error: WireErrorBody | null; message: string };
export async function wireRequest<T>(
  url: string,
  init: {
    method: string;
    bearer: string;
    headers?: Record<string, string>;
    body?: unknown;
    timeoutMs?: number;
    /** Fresh connection: a reset reused socket can make fetch resend a request on its own. */
    noReuse?: boolean;
  },
): Promise<{ ok: true; status: number; data: T } | WireFailure> {
  let res: Response;
  let ac: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (init.timeoutMs !== undefined && init.timeoutMs > 0) {
    ac = new AbortController();
    timer = setTimeout(() => ac?.abort(), init.timeoutMs);
    timer.unref?.();
  }
  try {
    res = await fetch(url, {
      method: init.method,
      headers: {
        authorization: `Bearer ${init.bearer}`,
        ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
        ...(init.headers ?? {}),
      },
      redirect: "error",
      ...(init.noReuse ? { keepalive: false } : {}),
      ...(ac ? { signal: ac.signal } : {}),
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    });
  } catch (err) {
    return {
      ok: false,
      status: 503,
      error: null,
      message: err instanceof Error ? err.message : "network_error",
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }

  if (res.status === 204) return { ok: true, status: 204, data: undefined as T };
  const text = await res.text();
  const parsed = parseJson(text) ?? null;
  if (!res.ok) {
    const errBody = parsed as WireErrorBody | null;
    const { code, reason, message } = errBody?.error ?? {};
    const named = code ? `${code}${reason ? `: ${reason}` : ""}` : `HTTP ${res.status}`;
    const msg = message?.startsWith(named) ? message : message ? `${named}. ${message}` : named;
    return { ok: false, status: res.status, error: errBody, message: msg };
  }
  return { ok: true, status: res.status, data: parsed as T };
}

export function requestOp<K extends OpName>(
  endpoint: string,
  { handle, generation }: Pick<Browse.BrowseSessionCursor, "handle" | "generation">,
  bearer: string,
  key: string,
  op: K,
  args: OpMap[K]["args"],
  effectRun?: string,
) {
  return wireRequest<OpReply<K>>(`${endpoint}${HTTP_V1_ROUTES.leaseOps(handle)}`, {
    method: "POST",
    bearer,
    headers: {
      "if-match": formatGenerationEtag(generation),
      "idempotency-key": key,
      [CATALOG_VERSION_HEADER]: CATALOG_VERSION,
      "x-belljar-state": "none",
      ...(effectRun ? { "x-belljar-effect-run": effectRun, connection: "close" } : {}),
    },
    ...(effectRun ? { noReuse: true } : {}),
    body: { op, args },
  });
}
