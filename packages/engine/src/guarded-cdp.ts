import { ControlAuthError } from "@belljar/contracts";
import type { ControlState } from "./control-state.ts";

const GUARDED_READ_ONLY_CDP_METHODS = new Set<string>([
  "Browser.getVersion",
  "Target.getTargets",
  "Target.getTargetInfo",
  "Target.getBrowserContexts",
  "Target.setDiscoverTargets",
  "Page.getFrameTree",
  "Page.getLayoutMetrics",
  "Page.getNavigationHistory",
  "Page.captureScreenshot",
  "Page.startScreencast",
  "Page.stopScreencast",
  "Page.screencastFrameAck",
  "DOM.getDocument",
  "DOM.describeNode",
  "DOM.getOuterHTML",
  "DOM.getAttributes",
  "DOM.getBoxModel",
  "DOM.querySelector",
  "DOM.querySelectorAll",
  "Accessibility.getFullAXTree",
  "Accessibility.getPartialAXTree",
  "CSS.getComputedStyleForNode",
  "CSS.getMatchedStylesForNode",
  "Network.getResponseBody",
  "Network.getRequestPostData",
  "Network.getCookies",
]);

const GUARDED_READ_ONLY_BROWSER_METHODS = new Set<string>([
  "Browser.getVersion",
  "Target.getTargets",
  "Target.getBrowserContexts",
  "Target.setDiscoverTargets",
]);

type GuardedState = Pick<
  ControlState,
  | "cdp"
  | "role"
  | "capability"
  | "leaseId"
  | "sessionId"
  | "ownedSessions"
  | "networkEnabled"
  | "socketRules"
  | "socketGuardActive"
  | "secretGuardsPending"
  | "ensureOpen"
  | "assertMutationAllowed"
  | "ensureTabContext"
  | "ensureNetworkEnabled"
  | "addUnsubscriber"
>;

export interface GuardedCdpSendOptions {
  scope?: "session" | "browser";
  sessionId?: string;
  allowRawRuntimeEnable?: boolean;
}

export function dispatchGuardedCdp<T extends Record<string, unknown> = Record<string, unknown>>(
  ctx: GuardedState,
  method: string,
  params?: Record<string, unknown>,
  options: GuardedCdpSendOptions = {},
): Promise<T> {
  ctx.ensureOpen();
  // A secret registered after attach arms its guards first; nothing is sent until they hold.
  const pending = ctx.secretGuardsPending;
  if (!pending) return sendGuardedCdp<T>(ctx, method, params, options);
  return pending.then(() => sendGuardedCdp<T>(ctx, method, params, options));
}

function sendGuardedCdp<T extends Record<string, unknown>>(
  ctx: GuardedState,
  method: string,
  params: Record<string, unknown> | undefined,
  options: GuardedCdpSendOptions,
): Promise<T> {
  ctx.ensureOpen();
  const isReadOnlyMethod = GUARDED_READ_ONLY_CDP_METHODS.has(method);
  if (!isReadOnlyMethod) {
    ctx.assertMutationAllowed(method);
  }

  const scope = options.scope ?? "session";
  if (scope === "browser") {
    if (
      (ctx.role === "observer" || ctx.capability === "read") &&
      !GUARDED_READ_ONLY_BROWSER_METHODS.has(method)
    ) {
      ctx.assertMutationAllowed(method);
    }
    // Without a context Chrome sets its default one; a lease that has its own would lose every download.
    if (method === "Browser.setDownloadBehavior") {
      return ctx
        .ensureTabContext()
        .then((browserContextId) => ctx.cdp.send<T>(method, { ...params, browserContextId }));
    }
    return ctx.cdp.send<T>(method, params);
  }

  if (
    (ctx.role === "observer" || ctx.capability === "read") &&
    options.sessionId !== undefined &&
    !ctx.ownedSessions.has(options.sessionId)
  ) {
    throw new ControlAuthError(
      ctx.role === "observer" ? "observer_mutation_forbidden" : "capability_exceeded",
      ctx.leaseId,
      "read-only/observer control cannot target another CDP session",
    );
  }

  const targetSessionId = options.sessionId ?? ctx.sessionId;
  // Disabling Network drops the socket rules (and they never apply while it is off): keep it enabled.
  if (method === "Network.disable") {
    // An empty vault lets it through; a later secret re-enables Network while its guards arm.
    if (ctx.socketGuardActive) {
      return ctx.ensureNetworkEnabled(targetSessionId).then(() => ({}) as T);
    }
    ctx.networkEnabled.delete(targetSessionId);
    ctx.socketRules.delete(targetSessionId);
  }
  const allowRawRuntimeEnable =
    ctx.role === "owner" && ctx.capability !== "read" && options.allowRawRuntimeEnable === true;

  const sent = ctx.cdp.send<T>(method, params, {
    sessionId: targetSessionId,
    ...(allowRawRuntimeEnable ? { allowRawRuntimeEnable: true } : {}),
  });
  if (method !== "Network.enable") return sent;
  return sent.then((result) => {
    ctx.networkEnabled.add(targetSessionId);
    return result;
  });
}

export function subscribeGuardedEvents(
  ctx: GuardedState,
  handler: (method: string, params: Record<string, unknown>, sessionId?: string) => void,
  options: {
    method?: string;
    sessionOnly?: boolean;
    onInactive?: () => void;
  } = {},
): () => void {
  ctx.ensureOpen();
  let active = true;
  let rawOff: () => void = () => {};
  const wrapped = (method: string, params: Record<string, unknown>, sid?: string): void => {
    if (!active) return;
    if (options.sessionOnly && sid !== ctx.sessionId) return;
    try {
      ctx.ensureOpen();
    } catch {
      unsubscribe();
      options.onInactive?.();
      return;
    }
    handler(method, params, sid);
  };
  if (options.method) {
    const eventMethod = options.method;
    rawOff = ctx.cdp.on(eventMethod, (params, sid) => {
      wrapped(eventMethod, params, sid);
    });
  } else {
    rawOff = ctx.cdp.onAnyEvent((method, params, sid) => {
      wrapped(method, params, sid);
    });
  }
  const unsubscribe = (): void => {
    if (!active) return;
    active = false;
    rawOff();
  };
  ctx.addUnsubscriber(unsubscribe);
  return unsubscribe;
}
