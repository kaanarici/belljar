import { debuglog } from "node:util";
import type * as Contracts from "@belljar/contracts";
import { READ_ONLY_EGRESS_BLOCKED, READ_ONLY_EGRESS_METHODS } from "@belljar/contracts";
import { CdpConnectionClosedError } from "./cdp.ts";
import { mapCdpResourceType } from "./control-network.ts";
import type { ControlState } from "./control-state.ts";
import { parseTargetUrl, redactHeaders, redactUrl, resolveAndValidateTarget } from "./egress.ts";

/** Headers a request hook may never set: routing, proxy credentials, and framing. */
const HOOK_FORBIDDEN_HEADER =
  /^(?::.*|host|connection|content-length|transfer-encoding|keep-alive|upgrade|te|trailer|proxy-.*)$/i;

type FetchHeader = { name: string; value: string };

interface PausedRequest {
  url?: string;
  method?: string;
  headers?: Record<string, string>;
  postData?: string;
  hasPostData?: boolean;
  postDataEntries?: Array<{ bytes?: string }>;
}

function mergeHookHeaders(base: Record<string, string>, extra: Record<string, string>): FetchHeader[] {
  const merged = new Map<string, FetchHeader>();
  for (const [name, value] of Object.entries(base)) merged.set(name.toLowerCase(), { name, value });
  for (const [name, value] of Object.entries(extra)) {
    if (!HOOK_FORBIDDEN_HEADER.test(name)) merged.set(name.toLowerCase(), { name, value: String(value) });
  }
  return [...merged.values()];
}

async function handleRequestStage(
  ctx: ControlState,
  sid: string,
  requestId: string,
  req: PausedRequest | undefined,
  resourceType: Contracts.ResourceType,
  networkId: string | undefined,
): Promise<void> {
  const rawUrl = req?.url ?? "";
  const parsed = rawUrl ? parseTargetUrl(rawUrl) : null;
  const refuse = (blockedReason: string, errorReason = "BlockedByClient"): void => {
    ctx.pushCdpReceipt({
      requestId,
      leaseId: ctx.leaseId,
      generation: ctx.generation,
      method: req?.method ?? "GET",
      url: redactUrl(rawUrl),
      origin: parsed?.origin ?? "",
      host: parsed?.hostname ?? "",
      resourceType,
      allowed: false,
      blockedReason,
      bytesSent: 0,
      bytesReceived: 0,
      startedAtMs: Date.now(),
      durationMs: 0,
      requestHeaders: redactHeaders(req?.headers ?? {}),
      responseHeaders: {},
    });
    resolvePaused(ctx, sid, requestId, "Fetch.failRequest", { errorReason });
  };
  // Secrets can be registered after a page loads: refresh this session's socket rules before it proceeds.
  if (ctx.secretVault) await ctx.armSocketGuard(sid);
  const exfil = await inspectPausedRequest(ctx, sid, req, networkId);
  if (ctx.closed) return;
  if (exfil) {
    refuse(
      exfil.encoding === "unscannable" ? "exfiltration_unscannable_body" : "exfiltration_blocked",
      "AccessDenied",
    );
    try {
      ctx.onExfilAttempt?.(exfil);
    } catch {
      // an observer failure must never reopen the request

      debuglog("belljar")("control-fetch: Audit callback failed");
    }
    return;
  }
  if (ctx.readOnly && !READ_ONLY_EGRESS_METHODS.has((req?.method ?? "GET").toUpperCase())) {
    refuse(READ_ONLY_EGRESS_BLOCKED, "AccessDenied");
    return;
  }
  if (ctx.stripTypes.has(resourceType)) {
    if (resourceType === "image" || resourceType === "media" || resourceType === "font") {
      ctx.broker.recordExternalStripped(resourceType);
    }
    refuse("asset_stripped");
    return;
  }
  const hook = ctx.requestHook;
  if (!hook || !parsed) {
    resolvePaused(ctx, sid, requestId, "Fetch.continueRequest");
    return;
  }
  const validation = await resolveAndValidateTarget(parsed, ctx.egressPolicy, parsed.protocol === "https:");
  if (!validation.allowed) {
    refuse(validation.reason);
    return;
  }
  let decision: Contracts.RequestHookDecision;
  try {
    decision = await hook({
      url: rawUrl,
      method: req?.method ?? "GET",
      resourceType,
      headers: { ...req?.headers },
    });
  } catch {
    decision = { kind: "block", reason: "hook_error" };
  }
  if (ctx.closed) return;
  switch (decision.kind) {
    case "continue":
      resolvePaused(ctx, sid, requestId, "Fetch.continueRequest");
      return;
    case "block":
      refuse(decision.reason ? `hook_blocked: ${decision.reason}` : "hook_blocked");
      return;
    case "setHeaders":
      resolvePaused(ctx, sid, requestId, "Fetch.continueRequest", {
        headers: mergeHookHeaders(req?.headers ?? {}, decision.headers ?? {}),
      });
      return;
    case "fulfill": {
      if (!Number.isInteger(decision.status) || decision.status < 100 || decision.status > 599) {
        refuse("hook_invalid_fulfill_status");
        return;
      }
      const responseHeaders = Object.entries(decision.headers ?? {})
        .filter(([name]) => !HOOK_FORBIDDEN_HEADER.test(name))
        .map(([name, value]) => ({ name, value: String(value) }));
      const body =
        typeof decision.body === "string"
          ? Buffer.from(decision.body, "utf8")
          : decision.body instanceof Uint8Array
            ? Buffer.from(decision.body)
            : Buffer.alloc(0);
      resolvePaused(ctx, sid, requestId, "Fetch.fulfillRequest", {
        responseCode: decision.status,
        responseHeaders,
        body: body.toString("base64"),
      });
      return;
    }
    default:
      refuse("hook_invalid_decision");
  }
}

/**
 * Scans a paused request (URL, headers, and the whole body) for out-of-scope vault secrets. A body that
 * cannot be read in full (a file- or blob-backed entry, or a failed `getRequestPostData`) fails closed.
 */
async function inspectPausedRequest(
  ctx: ControlState,
  sid: string,
  req: PausedRequest | undefined,
  networkId: string | undefined,
): Promise<Contracts.ExfilAttemptEvent | null> {
  const vault = ctx.secretVault;
  if (!vault || vault.size === 0 || !req?.url) return null;
  const headersOnly = (): Contracts.ExfilAttemptEvent | null =>
    vault.inspectOutbound({ url: req.url ?? "", ...(req.headers ? { headers: req.headers } : {}) }) ??
    vault.unscannableBody(req.url ?? "");
  const entries = req.postDataEntries ?? [];
  // An entry without inline bytes is file- or blob-backed: its contents never reach this scan.
  if (entries.some((e) => typeof e.bytes !== "string")) return headersOnly();
  let body: string | Uint8Array | undefined =
    entries.length > 0
      ? Buffer.concat(entries.map((e) => Buffer.from(e.bytes ?? "", "base64")))
      : req.postData;
  if (body === undefined && req.hasPostData) {
    const fetched = networkId
      ? await ctx.cdp
          .send<{ postData?: string; base64Encoded?: boolean }>(
            "Network.getRequestPostData",
            { requestId: networkId },
            sid,
          )
          .catch(() => {
            debuglog("belljar")("control-fetch: Request body unavailable");
            return null;
          })
      : null;
    if (typeof fetched?.postData !== "string") return headersOnly();
    body = fetched.base64Encoded ? Buffer.from(fetched.postData, "base64") : fetched.postData;
  }
  return vault.inspectOutbound({
    url: req.url,
    ...(req.headers ? { headers: req.headers } : {}),
    ...(body !== undefined ? { body } : {}),
  });
}

/** Resolves a paused request; if Chrome rejects the command, fail it rather than leave it hung. */
function resolvePaused(
  ctx: ControlState,
  sid: string,
  requestId: string,
  method: "Fetch.continueRequest" | "Fetch.continueResponse" | "Fetch.fulfillRequest" | "Fetch.failRequest",
  params: Record<string, unknown> = {},
): void {
  void ctx.cdp.send(method, { requestId, ...params }, sid).catch((error: unknown) => {
    if (error instanceof CdpConnectionClosedError || method === "Fetch.failRequest") return;
    return ctx.cdp
      .send("Fetch.failRequest", { requestId, errorReason: "Failed" }, sid)
      .catch(() => debuglog("belljar")("control-fetch: Failed to resolve request"));
  });
}

export function installFetchInterceptor(ctx: ControlState): void {
  if (ctx.fetchInterceptorInstalled) return;
  ctx.fetchInterceptorInstalled = true;
  const blockOffsiteHttpsRedirects = !ctx.egressPolicy.followOffsiteRedirects;
  const off = ctx.cdp.on("Fetch.requestPaused", (params, eventSid) => {
    if (eventSid === undefined) return;
    if (!ctx.ownedSessions.has(eventSid) && !ctx.childSessions.has(eventSid)) return;
    const sid: string = eventSid;
    const requestId = typeof params.requestId === "string" ? params.requestId : "";
    if (!requestId) return;
    const req = params.request as PausedRequest | undefined;
    const rawUrl = req?.url ?? "";
    const safeUrl = redactUrl(rawUrl);
    const parsed = rawUrl ? parseTargetUrl(rawUrl) : null;
    const resourceType = mapCdpResourceType(params.resourceType);

    const isResponseStage =
      typeof params.responseStatusCode === "number" || typeof params.responseErrorReason === "string";

    if (!isResponseStage) {
      const networkId = typeof params.networkId === "string" ? params.networkId : undefined;
      handleRequestStage(ctx, sid, requestId, req, resourceType, networkId).catch(() => {
        resolvePaused(ctx, sid, requestId, "Fetch.failRequest", { errorReason: "BlockedByClient" });
      });
      return;
    }

    if (typeof params.responseErrorReason === "string") {
      void ctx.cdp
        .send("Fetch.failRequest", { requestId, errorReason: params.responseErrorReason }, sid)
        .catch(() => debuglog("belljar")("control-fetch: Failed to resolve request"));
      return;
    }

    const status = typeof params.responseStatusCode === "number" ? params.responseStatusCode : 200;
    const isRedirect = status >= 300 && status < 400;
    if (blockOffsiteHttpsRedirects && isRedirect && rawUrl.startsWith("https:")) {
      const headerList = Array.isArray(params.responseHeaders)
        ? (params.responseHeaders as Array<{ name?: string; value?: string }>)
        : [];
      const responseHeadersMap: Record<string, string> = {};
      let locationValue: string | undefined;
      for (const h of headerList) {
        if (typeof h?.name !== "string" || typeof h?.value !== "string") continue;
        const lower = h.name.toLowerCase();
        responseHeadersMap[lower] = h.value;
        if (lower === "location") locationValue = h.value;
      }
      if (locationValue && parsed) {
        let redirectUrl: URL | null = null;
        try {
          redirectUrl = new URL(locationValue, rawUrl);
        } catch {
          redirectUrl = null;
        }
        const redirectTarget = redirectUrl ? parseTargetUrl(redirectUrl.toString()) : null;
        const blockReason = !redirectTarget
          ? "offsite_redirect_invalid"
          : redirectTarget.origin !== parsed.origin
            ? "offsite_redirect_blocked"
            : null;
        if (blockReason) {
          if (resourceType === "document" && sid === ctx.sessionId) {
            ctx.blockedNavRedirectReason = blockReason;
          }
          ctx.pushCdpReceipt({
            requestId,
            leaseId: ctx.leaseId,
            generation: ctx.generation,
            method: req?.method ?? "GET",
            url: safeUrl,
            origin: parsed.origin,
            host: parsed.hostname,
            resourceType,
            status: 403,
            allowed: false,
            blockedReason: blockReason,
            bytesSent: 0,
            bytesReceived: 0,
            startedAtMs: Date.now(),
            durationMs: 0,
            requestHeaders: redactHeaders(req?.headers ?? {}),
            responseHeaders: redactHeaders(responseHeadersMap),
          });
          void ctx.cdp
            .send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }, sid)
            .catch(() => debuglog("belljar")("control-fetch: Failed to block request"));
          return;
        }
      }
    }

    void ctx.cdp
      .send("Fetch.continueResponse", { requestId }, sid)
      .catch(() => debuglog("belljar")("control-fetch: Failed to continue response"));
  });
  ctx.unsubscribers.push(off);
}
