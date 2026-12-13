import { debuglog } from "node:util";
import type * as Contracts from "@belljar/contracts";
import type { ControlState } from "./control-state.ts";
import { parseTargetUrl, redactHeaders, redactUrl } from "./egress.ts";

const MAX_INFLIGHT_REQUESTS = 1000;

export function mapCdpResourceType(raw: unknown): Contracts.ResourceType {
  const value = String(raw ?? "").toLowerCase();
  if (value === "document") return "document";
  if (value === "xhr") return "xhr";
  if (value === "fetch") return "fetch";
  if (value === "script") return "script";
  if (value === "stylesheet") return "stylesheet";
  if (value === "image") return "image";
  if (value === "font") return "font";
  if (value === "media") return "media";
  return "other";
}

export function capitalizeResourceType(t: "image" | "media" | "font"): string {
  if (t === "image") return "Image";
  if (t === "media") return "Media";
  return "Font";
}

function trackNetworkRequests(ctx: ControlState) {
  return ctx.cdp.on("Network.requestWillBeSent", (params, sid) => {
    if (sid === undefined || !ctx.ownedSessions.has(sid)) return;
    const requestId = String(params.requestId ?? "");
    const req = params.request as
      | { url?: string; method?: string; headers?: Record<string, string> }
      | undefined;
    if (!requestId || !req?.url) return;
    const frameId = typeof params.frameId === "string" ? params.frameId : undefined;
    const parsed = parseTargetUrl(req.url);
    const safeUrl = redactUrl(req.url);
    const resourceType = mapCdpResourceType(params.type);

    if (!ctx.egressPolicy.followOffsiteRedirects && params.redirectResponse) {
      const redirectRes = params.redirectResponse as { url?: string } | undefined;
      const fromParsed = redirectRes?.url ? parseTargetUrl(redirectRes.url) : null;
      if (fromParsed && parsed && fromParsed.origin !== parsed.origin) {
        if (resourceType === "document" && sid === ctx.sessionId) {
          ctx.blockedNavRedirectReason = "offsite_redirect_blocked";
          void ctx.cdp
            .send("Page.stopLoading", undefined, sid)
            .catch(() => debuglog("belljar")("control-network: Could not stop loading"));
        }
        ctx.pushCdpReceipt({
          requestId: `${requestId}-redirect`,
          leaseId: ctx.leaseId,
          generation: ctx.generation,
          method: req.method ?? "GET",
          url: redactUrl(redirectRes?.url ?? req.url),
          origin: fromParsed.origin,
          host: fromParsed.hostname,
          resourceType,
          status: 403,
          allowed: false,
          blockedReason: "offsite_redirect_blocked",
          bytesSent: 0,
          bytesReceived: 0,
          startedAtMs: Date.now(),
          durationMs: 0,
          requestHeaders: redactHeaders(req.headers ?? {}),
          responseHeaders: {},
        });
      }
    }

    if (ctx.inFlight.size >= MAX_INFLIGHT_REQUESTS && !ctx.inFlight.has(requestId)) {
      ctx.inFlightOverflow += 1;
      return;
    }
    ctx.inFlight.set(requestId, {
      requestId,
      ...(frameId ? { frameId } : {}),
      method: req.method ?? "GET",
      url: safeUrl,
      origin: parsed?.origin ?? "",
      host: parsed?.hostname ?? "",
      resourceType,
      startedAtMs: Date.now(),
      requestHeaders: redactHeaders(req.headers ?? {}),
      responseHeaders: {},
    });
  });
}
export function installNetworkListeners(ctx: ControlState): void {
  const offFrameNav = ctx.cdp.on("Page.frameNavigated", (params, sid) => {
    if (sid !== ctx.sessionId) return;
    const frame = params.frame as { id?: string; parentId?: string } | undefined;
    if (frame?.id && !frame.parentId) {
      ctx.mainFrameId = frame.id;
    }
  });
  const offReq = trackNetworkRequests(ctx);
  const offRes = ctx.cdp.on("Network.responseReceived", (params, sid) => {
    if (sid === undefined || !ctx.ownedSessions.has(sid)) return;
    const requestId = String(params.requestId ?? "");
    const tracked = ctx.inFlight.get(requestId);
    const res = params.response as
      | { status?: number; headers?: Record<string, string>; mimeType?: string }
      | undefined;
    if (!res) return;
    const frameId = typeof params.frameId === "string" ? params.frameId : tracked?.frameId;
    const resourceType = tracked?.resourceType ?? mapCdpResourceType(params.type);
    if (tracked) {
      tracked.status = res.status;
      tracked.responseHeaders = redactHeaders(res.headers ?? {});
      tracked.contentType = res.mimeType;
    }
    const isMainFrame =
      sid === ctx.sessionId && (!ctx.mainFrameId || !frameId || frameId === ctx.mainFrameId);
    if (resourceType === "document" && typeof res.status === "number" && isMainFrame) {
      ctx.lastMainDocumentStatus = res.status;
      ctx.lastMainDocumentHeaders = redactHeaders(res.headers ?? {});
    }
  });
  const offDone = ctx.cdp.on("Network.loadingFinished", (params, sid) => {
    if (sid === undefined || !ctx.ownedSessions.has(sid)) return;
    const requestId = String(params.requestId ?? "");
    const tracked = ctx.inFlight.get(requestId);
    if (!tracked) return;
    ctx.inFlight.delete(requestId);
    const bytesReceived = typeof params.encodedDataLength === "number" ? params.encodedDataLength : 0;
    ctx.cdpBytes[tracked.resourceType] += bytesReceived;
    ctx.pushCdpReceipt({
      requestId,
      leaseId: ctx.leaseId,
      generation: ctx.generation,
      method: tracked.method,
      url: tracked.url,
      origin: tracked.origin,
      host: tracked.host,
      resourceType: tracked.resourceType,
      ...(tracked.status !== undefined ? { status: tracked.status } : {}),
      allowed: true,
      bytesSent: 0,
      bytesReceived,
      startedAtMs: tracked.startedAtMs,
      durationMs: Math.max(0, Date.now() - tracked.startedAtMs),
      requestHeaders: tracked.requestHeaders,
      responseHeaders: tracked.responseHeaders,
      ...(tracked.contentType
        ? { bodyMeta: { contentType: tracked.contentType, contentLength: bytesReceived } }
        : {}),
    });
  });
  const offFail = ctx.cdp.on("Network.loadingFailed", (params, sid) => {
    if (sid === undefined || !ctx.ownedSessions.has(sid)) return;
    const requestId = String(params.requestId ?? "");
    const tracked = ctx.inFlight.get(requestId);
    if (!tracked) return;
    ctx.inFlight.delete(requestId);
    const errorText = typeof params.errorText === "string" ? params.errorText : "network_error";
    ctx.pushCdpReceipt({
      requestId,
      leaseId: ctx.leaseId,
      generation: ctx.generation,
      method: tracked.method,
      url: tracked.url,
      origin: tracked.origin,
      host: tracked.host,
      resourceType: tracked.resourceType,
      allowed: false,
      blockedReason: errorText,
      bytesSent: 0,
      bytesReceived: 0,
      startedAtMs: tracked.startedAtMs,
      durationMs: Math.max(0, Date.now() - tracked.startedAtMs),
      requestHeaders: tracked.requestHeaders,
      responseHeaders: tracked.responseHeaders,
    });
  });
  const offDetached = ctx.cdp.on("Target.detachedFromTarget", (params) => {
    const detached = typeof params.sessionId === "string" ? params.sessionId : undefined;
    if (!detached || detached === ctx.sessionId || !ctx.ownedSessions.has(detached)) return;
    ctx.ownedSessions.delete(detached);
    for (const [targetId, sid] of ctx.tabSessions) {
      if (sid === detached) ctx.tabSessions.delete(targetId);
    }
  });

  ctx.unsubscribers.push(offFrameNav, offReq, offRes, offDone, offFail, offDetached);
}
