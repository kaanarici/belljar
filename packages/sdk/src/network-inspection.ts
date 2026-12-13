import type * as Contracts from "@belljar/contracts";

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
  | { requestId: string; part: "request_headers"; data: Record<string, string> }
  | { requestId: string; part: "response_headers"; data: Record<string, string> }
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

interface IndexedNetworkRequest {
  summary: NetworkRequestSummary;
  receipt?: Contracts.NetworkReceipt;
  exchange?: Contracts.CapturedApiExchange;
}

const PROXY_RECEIPT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const urlWithoutQuery = (url: string): string => url.split(/[?#]/, 1)[0] ?? url;

function indexNetworkRequests(
  receipts: readonly Contracts.NetworkReceipt[],
  exchanges: readonly Contracts.CapturedApiExchange[],
): Map<string, IndexedNetworkRequest> {
  // The egress proxy re-records each browser request under a UUID; fold it into its CDP twin.
  const cdpTwins = new Map<string, number>();
  const twinKey = (r: Contracts.NetworkReceipt): string => `${r.method} ${r.url}`;
  for (const r of receipts) {
    if (!PROXY_RECEIPT_ID.test(r.requestId)) cdpTwins.set(twinKey(r), (cdpTwins.get(twinKey(r)) ?? 0) + 1);
  }
  const byId = new Map<string, Contracts.NetworkReceipt>();
  for (const receipt of receipts) {
    const twins = cdpTwins.get(twinKey(receipt)) ?? 0;
    if (PROXY_RECEIPT_ID.test(receipt.requestId) && twins > 0) cdpTwins.set(twinKey(receipt), twins - 1);
    else byId.set(receipt.requestId, receipt);
  }
  const exchangeFor = new Map<string, Contracts.CapturedApiExchange>();
  const unmatched: Contracts.CapturedApiExchange[] = [];
  for (const exchange of exchanges) {
    const receipt =
      byId.get(exchange.requestId) ??
      [...byId.values()].find(
        (r) =>
          !exchangeFor.has(r.requestId) &&
          r.method === exchange.method &&
          urlWithoutQuery(r.url) === `${exchange.origin}${exchange.pathname}`,
      );
    if (receipt && !exchangeFor.has(receipt.requestId)) exchangeFor.set(receipt.requestId, exchange);
    else unmatched.push(exchange);
  }
  const index = new Map<string, IndexedNetworkRequest>();
  for (const receipt of byId.values()) {
    const exchange = exchangeFor.get(receipt.requestId);
    index.set(receipt.requestId, {
      receipt,
      ...(exchange ? { exchange } : {}),
      summary: {
        id: receipt.requestId,
        method: receipt.method,
        url: receipt.url,
        resourceType: receipt.resourceType,
        ...(receipt.status !== undefined ? { status: receipt.status } : {}),
        allowed: receipt.allowed,
        ...(receipt.blockedReason !== undefined ? { blockedReason: receipt.blockedReason } : {}),
        durationMs: receipt.durationMs,
        bytesReceived: receipt.bytesReceived,
        hasResponseBody: exchange?.responseBody !== undefined,
      },
    });
  }
  for (const exchange of unmatched) {
    if (index.has(exchange.requestId)) continue;
    index.set(exchange.requestId, {
      exchange,
      summary: {
        id: exchange.requestId,
        method: exchange.method,
        url: exchange.url,
        resourceType: "other",
        status: exchange.status,
        allowed: true,
        durationMs: exchange.durationMs,
        bytesReceived: exchange.responseBytes,
        hasResponseBody: exchange.responseBody !== undefined,
      },
    });
  }
  return index;
}

const isFailedRequest = (s: NetworkRequestSummary): boolean =>
  !s.allowed || s.blockedReason !== undefined || (s.status ?? 0) >= 400;
interface NetworkSource {
  receipts(): Contracts.NetworkReceipt[];
  apiExchanges(): Contracts.CapturedApiExchange[];
}

export function listNetworkRequests(
  session: NetworkSource,
  options: ListNetworkRequestsOptions = {},
): NetworkRequestSummary[] {
  const limit = Math.min(500, Math.max(0, Math.floor(options.limit ?? 50)));
  const { urlPattern, resourceType, statusMin, statusMax, onlyFailed } = options;
  const out: NetworkRequestSummary[] = [];
  for (const { summary } of indexNetworkRequests(session.receipts(), session.apiExchanges()).values()) {
    if (typeof urlPattern === "string" && !summary.url.toLowerCase().includes(urlPattern.toLowerCase()))
      continue;
    if (urlPattern instanceof RegExp && summary.url.search(urlPattern) === -1) continue;
    if (resourceType !== undefined && summary.resourceType !== resourceType) continue;
    if (statusMin !== undefined && (summary.status === undefined || summary.status < statusMin)) continue;
    if (statusMax !== undefined && (summary.status === undefined || summary.status > statusMax)) continue;
    if (onlyFailed && !isFailedRequest(summary)) continue;
    out.push(summary);
  }
  return limit === 0 ? [] : out.slice(-limit);
}

export function inspectNetworkRequest(
  session: NetworkSource,
  requestId: string,
  part: NetworkRequestPart,
  options: { maxBodyChars?: number } = {},
): NetworkRequestDetail | null {
  const entry = indexNetworkRequests(session.receipts(), session.apiExchanges()).get(requestId);
  if (!entry) return null;
  const { receipt, exchange } = entry;
  switch (part) {
    case "summary":
      return { requestId, part, data: entry.summary };
    case "request_headers":
      return { requestId, part, data: { ...(receipt?.requestHeaders ?? exchange?.requestHeaders) } };
    case "response_headers":
      return { requestId, part, data: { ...(receipt?.responseHeaders ?? exchange?.responseHeaders) } };
    case "response_body": {
      const body = exchange?.responseBody;
      if (!exchange || body === undefined) {
        return {
          requestId,
          part,
          data: null,
          note: "Response body not captured (non-API or binary resource).",
        };
      }
      const text = typeof body === "string" ? body : JSON.stringify(body);
      const maxChars = Math.max(0, Math.floor(options.maxBodyChars ?? 16_000));
      return {
        requestId,
        part,
        data: text.slice(0, maxChars),
        contentType: exchange.contentType,
        ...(text.length > maxChars ? { truncated: true } : {}),
      };
    }
  }
}
