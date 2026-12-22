import { debuglog } from "node:util";
import type * as Contracts from "@belljar/contracts";
import type { ControlState } from "./control-state.ts";
import { leavesSite, parseTargetUrl, redactHeaders, redactUrl } from "./egress.ts";

const MAX_INFLIGHT_REQUESTS = 1000;
const RESOURCE_TYPES: ReadonlySet<string> = new Set<Contracts.ResourceType>([
  "document",
  "xhr",
  "fetch",
  "script",
  "stylesheet",
  "image",
  "font",
  "media",
]);

export function mapCdpResourceType(raw: unknown): Contracts.ResourceType {
  const value = String(raw ?? "").toLowerCase();
  return RESOURCE_TYPES.has(value) ? (value as Contracts.ResourceType) : "other";
}

type ReceiptState = Pick<ControlState, "leaseId" | "generation" | "secretVault" | "cdpReceipts">;

export function pushCdpReceipt(
  ctx: ReceiptState,
  fields: Omit<Contracts.NetworkReceipt, "leaseId" | "generation">,
): void {
  const receipt = { ...fields, leaseId: ctx.leaseId, generation: ctx.generation };
  const vault = ctx.secretVault;
  if (!vault || vault.size === 0) {
    ctx.cdpReceipts.push(receipt);
    return;
  }
  const scrub = (headers: Record<string, string>): Record<string, string> =>
    Object.fromEntries(
      Object.entries(headers).map(([name, value]) => {
        const shown = vault.redact(value);
        // Chrome drops bytes from some headers it reports, so a value may hold part of a secret that is no copy of it.
        return [name, vault.showsPart(name, shown) ? "[REDACTED]" : shown];
      }),
    );
  ctx.cdpReceipts.push({
    ...receipt,
    method: vault.redact(receipt.method),
    url: vault.redact(receipt.url),
    origin: vault.redact(receipt.origin),
    host: vault.redact(receipt.host),
    requestHeaders: scrub(receipt.requestHeaders),
    responseHeaders: scrub(receipt.responseHeaders),
  });
}

/** Records a request Belljar refused before it left the browser. */
export function pushRefusal(
  ctx: ReceiptState,
  r: {
    requestId: string;
    method: string | undefined;
    url: string;
    resourceType: Contracts.ResourceType;
    blockedReason: string;
    status?: number;
    requestHeaders: Record<string, string> | undefined;
    responseHeaders?: Record<string, string>;
  },
): void {
  const parsed = parseTargetUrl(r.url);
  pushCdpReceipt(ctx, {
    requestId: r.requestId,
    method: r.method ?? "GET",
    url: redactUrl(r.url),
    origin: parsed?.origin ?? "",
    host: parsed?.hostname ?? "",
    resourceType: r.resourceType,
    ...(r.status !== undefined ? { status: r.status } : {}),
    allowed: false,
    blockedReason: r.blockedReason,
    bytesSent: 0,
    bytesReceived: 0,
    startedAtMs: Date.now(),
    durationMs: 0,
    requestHeaders: redactHeaders(r.requestHeaders ?? {}),
    responseHeaders: redactHeaders(r.responseHeaders ?? {}),
  });
}

/** CDP events write tab state only through `ControlState`, which ignores any session but the active one. */
type NetworkState = Pick<
  ControlState,
  | "cdp"
  | "ownedSessions"
  | "blankPopups"
  | "egressPolicy"
  | "inFlight"
  | "inFlightOverflow"
  | "cdpBytes"
  | "ticket"
  | "setMainFrame"
  | "recordMainDocument"
  | "recordBlockedNavRedirect"
  | "recordNavRedirect"
  | "detachSession"
  | "leaseId"
  | "generation"
  | "secretVault"
  | "cdpReceipts"
  | "addUnsubscriber"
  | "broker"
>;

function trackRequest(ctx: NetworkState, params: Record<string, unknown>, sid: string): void {
  const requestId = String(params.requestId ?? "");
  const req = params.request as
    | { url?: string; method?: string; headers?: Record<string, string> }
    | undefined;
  if (!requestId || !req?.url) return;
  const parsed = parseTargetUrl(req.url);
  const resourceType = mapCdpResourceType(params.type);
  const redirectFrom = (params.redirectResponse as { url?: string } | undefined)?.url;
  if (redirectFrom && parsed && resourceType === "document") ctx.recordNavRedirect(sid, parsed.origin);
  if (ctx.egressPolicy.followOffsiteRedirects === false && redirectFrom) {
    const fromParsed = parseTargetUrl(redirectFrom);
    if (fromParsed && parsed && leavesSite(fromParsed, parsed)) {
      if (resourceType === "document" && ctx.recordBlockedNavRedirect(sid, "offsite_redirect_blocked")) {
        void ctx.cdp
          .send("Page.stopLoading", undefined, sid)
          .catch(() => debuglog("belljar")("control-network: Could not stop loading"));
      }
      pushRefusal(ctx, {
        requestId: `${requestId}-redirect`,
        method: req.method,
        url: redirectFrom,
        resourceType,
        status: 403,
        blockedReason: "offsite_redirect_blocked",
        requestHeaders: req.headers,
      });
    }
  }
  if (ctx.inFlight.size >= MAX_INFLIGHT_REQUESTS && !ctx.inFlight.has(requestId)) {
    ctx.inFlightOverflow += 1;
    return;
  }
  ctx.inFlight.set(requestId, {
    requestId,
    ...(typeof params.frameId === "string" ? { frameId: params.frameId } : {}),
    method: req.method ?? "GET",
    url: redactUrl(req.url),
    origin: parsed?.origin ?? "",
    host: parsed?.hostname ?? "",
    resourceType,
    startedAtMs: Date.now(),
    requestHeaders: redactHeaders(req.headers ?? {}),
    responseHeaders: {},
  });
}

function trackResponse(ctx: NetworkState, params: Record<string, unknown>, sid: string): void {
  const tracked = ctx.inFlight.get(String(params.requestId ?? ""));
  const res = params.response as
    | { status?: number; headers?: Record<string, string>; mimeType?: string }
    | undefined;
  if (!res) return;
  if (tracked) {
    tracked.status = res.status;
    tracked.responseHeaders = redactHeaders(res.headers ?? {});
    tracked.contentType = res.mimeType;
  }
  const resourceType = tracked?.resourceType ?? mapCdpResourceType(params.type);
  if (resourceType === "document" && typeof res.status === "number") {
    const frameId = typeof params.frameId === "string" ? params.frameId : tracked?.frameId;
    ctx.recordMainDocument(sid, frameId, res.status, res.headers ?? {});
  }
}

function settleRequest(ctx: NetworkState, params: Record<string, unknown>, failed: boolean): void {
  const requestId = String(params.requestId ?? "");
  const tracked = ctx.inFlight.get(requestId);
  if (!tracked) return;
  ctx.inFlight.delete(requestId);
  const bytesReceived =
    !failed && typeof params.encodedDataLength === "number" ? params.encodedDataLength : 0;
  ctx.cdpBytes[tracked.resourceType] += bytesReceived;
  const { frameId: _frameId, status, contentType, ...base } = tracked;
  pushCdpReceipt(ctx, {
    ...base,
    ...(!failed && status !== undefined ? { status } : {}),
    allowed: !failed,
    ...(failed
      ? { blockedReason: typeof params.errorText === "string" ? params.errorText : "network_error" }
      : {}),
    bytesSent: 0,
    bytesReceived,
    durationMs: Math.max(0, Date.now() - tracked.startedAtMs),
    ...(!failed && contentType ? { bodyMeta: { contentType, contentLength: bytesReceived } } : {}),
  });
}

/**
 * Appends this lease's broker receipts to `cdpReceipts` as they arrive, so `networkReceipts()` is one
 * append-only stream whose earlier items never shift. Partial broker test doubles get no stream.
 */
function followBrokerReceipts(ctx: NetworkState): void {
  const mine = (r: Contracts.NetworkReceipt) => r.leaseId === ctx.leaseId && r.generation === ctx.generation;
  for (const r of ctx.broker.getReceipts?.() ?? []) if (mine(r)) ctx.cdpReceipts.push(r);
  const off = ctx.broker.onReceipt?.((r) => {
    if (mine(r)) ctx.cdpReceipts.push(r);
  });
  if (off) ctx.addUnsubscriber(off);
}

export function installNetworkListeners(ctx: NetworkState): void {
  followBrokerReceipts(ctx);
  const owned =
    (handler: (params: Record<string, unknown>, sid: string) => void) =>
    (params: Record<string, unknown>, sid?: string) => {
      if (sid !== undefined && ctx.ownedSessions.has(sid)) handler(params, sid);
    };
  ctx.addUnsubscriber(
    ctx.cdp.on("Page.frameNavigated", (params, sid) => {
      const frame = params.frame as { id?: string; parentId?: string; url?: string } | undefined;
      // Only a load is reported here, whatever a script does to the address.
      if (sid && frame && !frame.parentId && !frame.url?.startsWith("about:")) ctx.blankPopups.delete(sid);
      const at = ctx.ticket();
      if (frame?.id && !frame.parentId && sid === at.sessionId) ctx.setMainFrame(frame.id, at);
    }),
    ctx.cdp.on(
      "Network.requestWillBeSent",
      owned((params, sid) => trackRequest(ctx, params, sid)),
    ),
    ctx.cdp.on(
      "Network.responseReceived",
      owned((params, sid) => trackResponse(ctx, params, sid)),
    ),
    ctx.cdp.on(
      "Network.loadingFinished",
      owned((params) => settleRequest(ctx, params, false)),
    ),
    ctx.cdp.on(
      "Network.loadingFailed",
      owned((params) => settleRequest(ctx, params, true)),
    ),
    ctx.cdp.on("Target.detachedFromTarget", (params) => {
      if (typeof params.sessionId === "string") ctx.detachSession(params.sessionId);
    }),
  );
}
