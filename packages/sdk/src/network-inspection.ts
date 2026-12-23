import type * as Contracts from "@belljar/contracts";
import { defined } from "@belljar/contracts";

export interface NetworkRequestSummary {
  id: string;
  method: string;
  url: string;
  resourceType: string;
  status?: number;
  allowed: boolean;
  blockedReason?: string;
  durationMs: number;
  bytesReceived: number;
  hasResponseBody: boolean;
}

export type NetworkRequestPart = "summary" | "request_headers" | "response_headers" | "response_body";

export type NetworkRequestDetail =
  | { requestId: string; part: "summary"; data: NetworkRequestSummary }
  | { requestId: string; part: "request_headers" | "response_headers"; data: Record<string, string> }
  | {
      requestId: string;
      part: "response_body";
      data: string | null;
      contentType?: string;
      truncated?: boolean;
      note?: string;
    };

export interface ListNetworkRequestsOptions {
  urlPattern?: string | RegExp;
  resourceType?: string;
  statusMin?: number;
  statusMax?: number;
  onlyFailed?: boolean;
  limit?: number;
}

interface Seen {
  readonly summary: NetworkRequestSummary;
  readonly receipt?: Contracts.NetworkReceipt;
  readonly exchange?: Contracts.CapturedApiExchange;
}
interface NetworkSource {
  receipts(): Contracts.NetworkReceipt[];
  apiExchanges(): Contracts.CapturedApiExchange[];
}

/** The egress proxy names what it sees by UUIDs, and Chrome by numbers. */
const PROXY_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const pageOf = (url: string) => url.replace(/[?#].*/s, "");

/** Every request once: what the browser and the proxy saw of it, and what was captured of its answer. */
function requestsOf(session: NetworkSource): Seen[] {
  const receipts = session.receipts();
  const keyOf = ({ method, url }: Contracts.NetworkReceipt) => `${method} ${url}`;
  // As often as the browser asked for something, the proxy has it a second time.
  const twins = new Map<string, number>();
  const isOfProxy = ({ requestId }: Contracts.NetworkReceipt) => PROXY_ID.test(requestId);
  for (const one of receipts) if (!isOfProxy(one)) twins.set(keyOf(one), (twins.get(keyOf(one)) ?? 0) + 1);
  const seen = new Map<string, { receipt?: Contracts.NetworkReceipt; exchange?: Seen["exchange"] }>();
  for (const receipt of receipts) {
    const left = twins.get(keyOf(receipt)) ?? 0;
    if (isOfProxy(receipt) && left > 0) twins.set(keyOf(receipt), left - 1);
    else seen.set(receipt.requestId, { receipt });
  }
  const others: Contracts.CapturedApiExchange[] = [];
  for (const exchange of session.apiExchanges()) {
    const { requestId, method, origin, pathname } = exchange;
    const entry =
      seen.get(requestId) ??
      [...seen.values()].find(
        ({ receipt, exchange }) =>
          !exchange && receipt?.method === method && pageOf(receipt.url) === `${origin}${pathname}`,
      );
    if (entry && !entry.exchange) entry.exchange = exchange;
    else others.push(exchange);
  }
  for (const exchange of others)
    if (!seen.has(exchange.requestId)) seen.set(exchange.requestId, { exchange });

  return [...seen.values()].map(({ receipt, exchange }) => {
    const asked = (receipt ?? exchange) as Contracts.NetworkReceipt & Contracts.CapturedApiExchange;
    const { requestId: id, method, url, status, durationMs } = asked;
    const summary = {
      id,
      method,
      url,
      resourceType: receipt?.resourceType ?? "other",
      status,
      allowed: receipt?.allowed ?? true,
      blockedReason: receipt?.blockedReason,
      durationMs,
      bytesReceived: receipt?.bytesReceived ?? exchange?.responseBytes ?? 0,
      hasResponseBody: exchange?.responseBody !== undefined,
    };
    return { summary: defined(summary), receipt, exchange };
  });
}

export function listNetworkRequests(
  session: NetworkSource,
  { urlPattern, resourceType, statusMin, statusMax, onlyFailed, limit = 50 }: ListNetworkRequestsOptions = {},
): NetworkRequestSummary[] {
  const isWanted = ({ url, resourceType: type, status, allowed, blockedReason }: NetworkRequestSummary) =>
    (typeof urlPattern === "string"
      ? url.toLowerCase().includes(urlPattern.toLowerCase())
      : !urlPattern || url.search(urlPattern) >= 0) &&
    (resourceType === undefined || type === resourceType) &&
    (statusMin === undefined || (status ?? Number.NaN) >= statusMin) &&
    (statusMax === undefined || (status ?? Number.NaN) <= statusMax) &&
    (!onlyFailed || !allowed || blockedReason !== undefined || (status ?? 0) >= 400);
  const found = requestsOf(session).flatMap(({ summary }) => (isWanted(summary) ? summary : []));
  const most = Math.min(500, Math.max(0, Math.floor(limit)));
  return most ? found.slice(-most) : [];
}

export function inspectNetworkRequest(
  session: NetworkSource,
  requestId: string,
  part: NetworkRequestPart,
  { maxBodyChars = 16_000 }: { maxBodyChars?: number } = {},
): NetworkRequestDetail | null {
  const found = requestsOf(session).find(({ summary }) => summary.id === requestId);
  if (!found) return null;
  const { summary, receipt, exchange } = found;
  if (part === "summary") return { requestId, part, data: summary };
  if (part !== "response_body") {
    const side = part === "request_headers" ? "requestHeaders" : "responseHeaders";
    return { requestId, part, data: { ...(receipt?.[side] ?? exchange?.[side]) } };
  }
  const body = exchange?.responseBody;
  if (body === undefined)
    return { requestId, part, data: null, note: "Response body not captured (non-API or binary resource)." };
  const text = typeof body === "string" ? body : JSON.stringify(body);
  const data = text.slice(0, Math.max(0, Math.floor(maxBodyChars)));
  const truncated = data.length < text.length || undefined;
  return defined({ requestId, part, data, contentType: exchange?.contentType, truncated });
}
