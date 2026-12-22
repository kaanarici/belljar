import { debuglog } from "node:util";
import type * as Contracts from "@belljar/contracts";
import { READ_ONLY_EGRESS_BLOCKED, READ_ONLY_EGRESS_METHODS } from "@belljar/contracts";
import { CdpConnectionClosedError } from "./cdp.ts";
import { mapCdpResourceType, pushRefusal } from "./control-network.ts";
import type { ControlState, HeldWorker } from "./control-state.ts";
import {
  applyBlindInjectionsToFetchHeaders,
  type FetchHeader,
  fetchHeadersToRecord,
} from "./egress/blind-injection.ts";
import {
  type ParsedTarget,
  parseTargetUrl,
  resolveAndValidateTarget,
  type SecretVaultLike,
} from "./egress.ts";
import { SentHeaders } from "./sent-headers.ts";

/** Headers a request hook may never set: routing, proxy credentials, and framing. */
const HOOK_FORBIDDEN_HEADER =
  /^(?::.*|host|connection|content-length|transfer-encoding|keep-alive|upgrade|te|trailer|proxy-.*)$/i;

/** The Fetch gate reads policy and writes only receipts and the active tab's blocked-redirect fact. */
type FetchState = Pick<
  ControlState,
  | "cdp"
  | "ownedSessions"
  | "childSessions"
  | "heldWorkers"
  | "tabSessions"
  | "sessionId"
  | "guardsRequests"
  | "pausedOnBrowser"
  | "interceptsEveryRequest"
  | "role"
  | "egressPolicy"
  | "secretVault"
  | "socketGuardActive"
  | "onExfilAttempt"
  | "readOnly"
  | "stripTypes"
  | "broker"
  | "requestHook"
  | "closed"
  | "fetchInterceptorInstalled"
  | "armSocketGuard"
  | "recordBlockedNavRedirect"
  | "leaseId"
  | "generation"
  | "principalId"
  | "frames"
  | "cdpReceipts"
  | "addUnsubscriber"
>;

/** Past this the oldest are forgotten, and only checked twice. */
const MAX_CHECKED = 4_096;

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

/** One paused request and where to answer it. */
interface Pause {
  readonly requestId: string;
  /** Absent when it paused on the browser's own session. */
  readonly session?: string | undefined;
  /** The tab, frame or worker it is from. */
  readonly sid: string;
  /** Called when it may leave. Until then it counts as unseen: Chrome lets it go when its tab closes. */
  readonly pass?: () => void;
}

async function handleRequestStage(
  ctx: FetchState,
  at: Pause,
  req: PausedRequest | undefined,
  resourceType: Contracts.ResourceType,
  networkId: string | undefined,
  frameId: string | undefined,
  frameOrigins: ReadonlyMap<string, string>,
  sent: SentHeaders,
  worker: HeldWorker | undefined,
): Promise<void> {
  const { requestId, sid } = at;
  const rawUrl = req?.url ?? "";
  let requestHeaders = req?.headers;
  const parsed = rawUrl ? parseTargetUrl(rawUrl) : null;
  const refuse = (blockedReason: string, errorReason = "BlockedByClient"): void => {
    pushRefusal(ctx, {
      requestId,
      method: req?.method,
      url: rawUrl,
      resourceType,
      blockedReason,
      requestHeaders,
    });
    resolvePaused(ctx, at, "Fetch.failRequest", { errorReason });
  };
  // Its script never loads, so the page is told that registering it failed and goes on without it.
  if (worker?.script === rawUrl && ctx.interceptsEveryRequest) {
    refuse("service_worker_refused");
    return;
  }
  // Secrets can be registered after a page loads: refresh this session's socket rules before it proceeds.
  if (ctx.socketGuardActive && (ctx.ownedSessions.has(sid) || ctx.childSessions.has(sid)))
    await ctx.armSocketGuard(sid);
  const vault = ctx.secretVault;
  let exfil: Contracts.ExfilAttemptEvent | null = null;
  if (req && vault?.guards(rawUrl)) {
    if (parsed?.protocol === "https:") {
      let exact = networkId ? sent.take(networkId, rawUrl) : undefined;
      const hidden = exact ? null : vault.hiddenCopy(rawUrl, req.headers ?? {});
      if (hidden && networkId) exact = await sent.wait(networkId, rawUrl);
      if (hidden && !exact) exfil = hidden;
      requestHeaders = { ...req.headers, ...exact };
    }
    exfil ??= await inspectPausedRequest(ctx, sid, vault, { ...req, headers: requestHeaders }, networkId);
  }
  if (ctx.closed) return;
  if (exfil) {
    refuse(
      exfil.encoding === "unscannable"
        ? `exfiltration_unscannable_${exfil.location}`
        : "exfiltration_blocked",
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
  if (!parsed) {
    resolvePaused(ctx, at, "Fetch.continueRequest");
    return;
  }
  let validated = false;
  let hookHeaders: FetchHeader[] | undefined;
  const hook = ctx.requestHook;
  if (hook) {
    const validation = await resolveAndValidateTarget(parsed, ctx.egressPolicy, parsed.protocol === "https:");
    if (!validation.allowed) {
      refuse(validation.reason);
      return;
    }
    validated = true;
    const outcome = await runRequestHook(ctx, at, req, resourceType, hook, refuse);
    if (!outcome) return;
    hookHeaders = outcome.headers;
  }
  await continueWithBlindSecrets(ctx, at, req, parsed, {
    hookHeaders,
    validated,
    refuse,
    frameId,
    resourceType,
    frameOrigins,
  });
}

/** Runs the hook on the page's own headers; returns how to continue, or null once it resolved the request. */
async function runRequestHook(
  ctx: FetchState,
  at: Pause,
  req: PausedRequest | undefined,
  resourceType: Contracts.ResourceType,
  hook: Contracts.RequestHookHandler,
  refuse: (blockedReason: string) => void,
): Promise<{ headers?: FetchHeader[] } | null> {
  let decision: Contracts.RequestHookDecision;
  try {
    decision = await hook({
      url: req?.url ?? "",
      method: req?.method ?? "GET",
      resourceType,
      headers: { ...req?.headers },
    });
  } catch {
    decision = { kind: "block", reason: "hook_error" };
  }
  if (ctx.closed) return null;
  switch (decision.kind) {
    case "continue":
      return {};
    case "setHeaders":
      return { headers: mergeHookHeaders(req?.headers ?? {}, decision.headers ?? {}) };
    case "block":
      refuse(decision.reason ? `hook_blocked: ${decision.reason}` : "hook_blocked");
      return null;
    case "fulfill": {
      if (!Number.isInteger(decision.status) || decision.status < 100 || decision.status > 599) {
        refuse("hook_invalid_fulfill_status");
        return null;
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
      resolvePaused(ctx, at, "Fetch.fulfillRequest", {
        responseCode: decision.status,
        responseHeaders,
        body: body.toString("base64"),
      });
      return null;
    }
    default:
      refuse("hook_invalid_decision");
      return null;
  }
}

/**
 * Continues a request, placing matching blind-injected secrets on `https://` only (plain `http://` is
 * injected by the broker, so Chrome never holds those). Egress/SSRF policy is checked before any secret
 * is attached, and the hook above never sees one.
 */
function frameInitiatorOrigin(
  ctx: FetchState,
  sid: string,
  frameId: string | undefined,
  frameOrigins: ReadonlyMap<string, string>,
): string | undefined {
  if (!frameId) return undefined;
  const tracked = frameOrigins.get(`${sid}::${frameId}`);
  if (tracked) return tracked;
  const frame = ctx.frames?.get(sid) ?? ctx.frames?.get(`${sid}::${frameId}`);
  if (!frame?.url) return undefined;
  const parsed = URL.parse(frame.url);
  return parsed && (parsed.protocol === "http:" || parsed.protocol === "https:") ? parsed.origin : undefined;
}

async function continueWithBlindSecrets(
  ctx: FetchState,
  at: Pause,
  req: PausedRequest | undefined,
  parsed: ParsedTarget,
  opts: {
    hookHeaders?: FetchHeader[];
    validated: boolean;
    refuse: (blockedReason: string) => void;
    frameId?: string;
    resourceType: Contracts.ResourceType;
    frameOrigins: ReadonlyMap<string, string>;
  },
): Promise<void> {
  const rawUrl = req?.url ?? "";
  const method = req?.method ?? "GET";
  const entries =
    parsed.protocol === "https:"
      ? (ctx.secretVault?.resolveBlindInjections(rawUrl, method, ctx.principalId) ?? [])
      : [];
  const initiatorOrigin =
    opts.resourceType === "document"
      ? undefined
      : frameInitiatorOrigin(ctx, at.sid, opts.frameId, opts.frameOrigins);
  const injected =
    entries.length > 0
      ? applyBlindInjectionsToFetchHeaders(
          opts.hookHeaders ? fetchHeadersToRecord(opts.hookHeaders) : { ...req?.headers },
          new URL(rawUrl),
          method,
          entries,
          { headers: req?.headers, ...(initiatorOrigin ? { initiatorOrigin } : {}) },
        )
      : null;
  if (injected && !opts.validated) {
    const validation = await resolveAndValidateTarget(parsed, ctx.egressPolicy, true);
    if (ctx.closed) return;
    if (!validation.allowed) {
      opts.refuse(validation.reason);
      return;
    }
  }
  const headers = injected ?? opts.hookHeaders;
  resolvePaused(ctx, at, "Fetch.continueRequest", headers ? { headers } : {});
}

/**
 * Scans a paused request (URL, `req.headers`, and the whole body) for out-of-scope vault secrets. A body that
 * cannot be read in full (a file- or blob-backed entry, or a failed `getRequestPostData`) fails closed.
 */
async function inspectPausedRequest(
  ctx: FetchState,
  sid: string,
  vault: SecretVaultLike,
  req: PausedRequest,
  networkId: string | undefined,
): Promise<Contracts.ExfilAttemptEvent | null> {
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
  return vault.inspectInTurns({
    url: req.url ?? "",
    ...(req.headers ? { headers: req.headers } : {}),
    ...(body !== undefined ? { body } : {}),
  });
}

/** Resolves a paused request; if Chrome rejects the command, fail it rather than leave it hung. */
function resolvePaused(
  ctx: FetchState,
  { requestId, session, pass }: Pick<Pause, "requestId" | "session" | "pass">,
  method: "Fetch.continueRequest" | "Fetch.continueResponse" | "Fetch.fulfillRequest" | "Fetch.failRequest",
  params: Record<string, unknown> = {},
): void {
  if (session === undefined) ctx.pausedOnBrowser.delete(requestId);
  if (method === "Fetch.continueRequest") pass?.();
  void ctx.cdp.send(method, { requestId, ...params }, session).catch((error: unknown) => {
    if (error instanceof CdpConnectionClosedError || method === "Fetch.failRequest") return;
    return ctx.cdp
      .send("Fetch.failRequest", { requestId, errorReason: "Failed" }, session)
      .catch(() => debuglog("belljar")("control-fetch: Failed to resolve request"));
  });
}

/** Lets a request go on as it was when it paused on the browser's own session. */
function passOn(ctx: FetchState, requestId: string, params: Record<string, unknown>): void {
  const { responseErrorReason: errorReason, responseStatusCode } = params;
  if (errorReason) resolvePaused(ctx, { requestId }, "Fetch.failRequest", { errorReason });
  else
    resolvePaused(
      ctx,
      { requestId },
      responseStatusCode === undefined ? "Fetch.continueRequest" : "Fetch.continueResponse",
    );
}

/** Why a paused https redirect response must not be followed, or null when it stays on its origin. */
function offsiteRedirect(
  params: Record<string, unknown>,
  rawUrl: string,
): { reason: string; headers: Record<string, string> } | null {
  const status = params.responseStatusCode as number;
  const origin = parseTargetUrl(rawUrl)?.origin;
  if (status < 300 || status >= 400 || !rawUrl.startsWith("https:") || !origin) return null;
  const headers: Record<string, string> = {};
  for (const h of Array.isArray(params.responseHeaders) ? (params.responseHeaders as FetchHeader[]) : []) {
    if (typeof h?.name === "string" && typeof h?.value === "string") headers[h.name.toLowerCase()] = h.value;
  }
  if (!headers.location) return null;
  const target = URL.canParse(headers.location, rawUrl)
    ? parseTargetUrl(new URL(headers.location, rawUrl).toString())
    : null;
  if (!target) return { reason: "offsite_redirect_invalid", headers };
  return target.origin !== origin ? { reason: "offsite_redirect_blocked", headers } : null;
}

export function installFetchInterceptor(ctx: FetchState): void {
  if (ctx.fetchInterceptorInstalled) return;
  ctx.fetchInterceptorInstalled = true;
  const blockOffsiteHttpsRedirects = !ctx.egressPolicy.followOffsiteRedirects;
  const frameOrigins = new Map<string, string>();
  const sent = new SentHeaders();
  /** Network ids of the requests that paused on their own tab or frame and may leave. */
  const checked = new Set<string>();
  if (ctx.secretVault)
    ctx.addUnsubscriber(
      ctx.cdp.on("Network.requestWillBeSent", (params, sid) => {
        if (sid === undefined || (!ctx.ownedSessions.has(sid) && !ctx.childSessions.has(sid))) return;
        const { url } = (params.request ?? {}) as { url?: unknown };
        if (typeof url === "string" && url.startsWith("https:") && ctx.secretVault?.guards(url))
          sent.add(sid, params);
      }),
    );
  for (const ended of ["Network.loadingFinished", "Network.loadingFailed"])
    ctx.addUnsubscriber(
      ctx.cdp.on(ended, ({ requestId }) => {
        sent.drop(String(requestId));
        checked.delete(String(requestId));
      }),
    );
  ctx.addUnsubscriber(
    ctx.cdp.on("Target.detachedFromTarget", ({ sessionId }) => sent.leave(String(sessionId))),
  );
  const offNav = ctx.cdp.on("Page.frameNavigated", (params, sid) => {
    if (sid === undefined || (!ctx.ownedSessions.has(sid) && !ctx.childSessions.has(sid))) return;
    const frame = params.frame as { id?: unknown; parentId?: unknown; url?: unknown } | undefined;
    if (typeof frame?.id !== "string" || typeof frame.url !== "string") return;
    if (frame.parentId === undefined) sent.leave(sid);
    const parsed = URL.parse(frame.url);
    const key = `${sid}::${frame.id}`;
    if (parsed && (parsed.protocol === "http:" || parsed.protocol === "https:")) {
      if (frameOrigins.size >= 512 && !frameOrigins.has(key)) {
        const oldest = frameOrigins.keys().next().value;
        if (oldest !== undefined) frameOrigins.delete(oldest);
      }
      frameOrigins.set(key, parsed.origin);
    } else {
      frameOrigins.delete(key);
    }
  });
  const offDetach = ctx.cdp.on("Page.frameDetached", (params, sid) => {
    if (sid === undefined || typeof params.frameId !== "string") return;
    frameOrigins.delete(`${sid}::${params.frameId}`);
  });
  const off = ctx.cdp.on("Fetch.requestPaused", (params, session) => {
    const requestId = typeof params.requestId === "string" ? params.requestId : "";
    if (!requestId) return;
    const networkId = typeof params.networkId === "string" ? params.networkId : undefined;
    const frameId = typeof params.frameId === "string" ? params.frameId : undefined;
    const requesting = typeof params.responseStatusCode !== "number";
    // The browser's own session reports every request, after the tab or frame it is from. What was not let through
    // there is from a shared or service worker, or from a tab that has closed. That can be another tab's request:
    // until a popup loads a page of its own, it sends through its opener and pauses there.
    const worker = session === undefined ? ctx.heldWorkers.get(frameId ?? "") : undefined;
    if (session === undefined) {
      if (ctx.role !== "owner") return;
      if (!worker && (!ctx.guardsRequests || (networkId && checked.has(networkId)))) {
        passOn(ctx, requestId, params);
        return;
      }
      ctx.pausedOnBrowser.add(requestId);
    } else {
      if (!ctx.ownedSessions.has(session) && !ctx.childSessions.has(session)) return;
      // A redirect keeps the id, and is another request to allow.
      if (requesting && networkId) checked.delete(networkId);
    }
    const sid = session ?? worker?.sessionId ?? ctx.tabSessions.get(frameId ?? "") ?? ctx.sessionId;
    const pass = () => {
      if (session === undefined || !networkId) return;
      checked.add(networkId);
      const [oldest] = checked;
      if (checked.size > MAX_CHECKED && oldest) checked.delete(oldest);
    };
    const at = { requestId, session, sid, pass };
    const req = params.request as PausedRequest | undefined;
    const resourceType = mapCdpResourceType(params.resourceType);
    if (typeof params.responseErrorReason === "string") {
      resolvePaused(ctx, at, "Fetch.failRequest", { errorReason: params.responseErrorReason });
      return;
    }
    if (requesting) {
      handleRequestStage(ctx, at, req, resourceType, networkId, frameId, frameOrigins, sent, worker).catch(
        () => {
          resolvePaused(ctx, at, "Fetch.failRequest", { errorReason: "BlockedByClient" });
        },
      );
      return;
    }
    const blocked = blockOffsiteHttpsRedirects ? offsiteRedirect(params, req?.url ?? "") : null;
    if (!blocked) {
      resolvePaused(ctx, at, "Fetch.continueResponse");
      return;
    }
    if (resourceType === "document") ctx.recordBlockedNavRedirect(sid, blocked.reason);
    pushRefusal(ctx, {
      requestId,
      method: req?.method,
      url: req?.url ?? "",
      resourceType,
      status: 403,
      blockedReason: blocked.reason,
      requestHeaders: req?.headers,
      responseHeaders: blocked.headers,
    });
    resolvePaused(ctx, at, "Fetch.failRequest", { errorReason: "BlockedByClient" });
  });
  ctx.addUnsubscriber(offNav);
  ctx.addUnsubscriber(offDetach);
  ctx.addUnsubscriber(off);
}
