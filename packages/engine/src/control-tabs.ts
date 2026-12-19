import { debuglog } from "node:util";
import type * as Contracts from "@belljar/contracts";
import { ActionRefusalError, EgressRefusedError, TabError } from "@belljar/contracts";
import type { CdpTargetInfo, ControlState, TabIdentitySeed } from "./control-state.ts";
import { redactUrl } from "./egress.ts";
import * as Identity from "./identity.ts";
import { type NavigationState, navigate } from "./navigation.ts";

/** Tab custody: reads ownership and drives switches only through `ControlState`'s fenced transitions. */
type TabState = NavigationState &
  Pick<
    ControlState,
    | "sessionId"
    | "activeTargetId"
    | "tabSessions"
    | "identitySeed"
    | "renderProfile"
    | "identity"
    | "readiness"
    | "fetchPatterns"
    | "readOnly"
    | "secretVault"
    | "role"
    | "ensureTabContext"
    | "ensureNetworkEnabled"
    | "armReadOnlyPage"
    | "armSocketGuard"
    | "armFrameAutoAttach"
    | "addUnsubscriber"
    | "beginTabSwitch"
    | "activateInOrder"
    | "adoptTab"
    | "activateTab"
    | "detachSession"
  >;

/** Page targets in this lease's browser context; the attached one is `active`. */
export async function listTabs(ctx: TabState): Promise<Contracts.TabInfo[]> {
  ctx.ensureOpen();
  const contextId = await ctx.ensureTabContext();
  const { targetInfos } = await ctx.cdp.send<{ targetInfos: CdpTargetInfo[] }>("Target.getTargets");
  return targetInfos
    .filter((t) => t.type === "page" && t.browserContextId === contextId)
    .map((t) => toTabInfo(ctx, t));
}

/** Opens a tab in the lease context with full custody; `url` goes through egress-enforced `navigate`. */
export async function openTab(ctx: TabState, url?: string): Promise<Contracts.TabInfo> {
  ctx.ensureOpen();
  ctx.assertMutationAllowed("openTab");
  const browserContextId = await ctx.ensureTabContext();
  const previousTargetId = ctx.activeTargetId;
  const { targetId } = await ctx.cdp.send<{ targetId: string }>("Target.createTarget", {
    url: "about:blank",
    browserContextId,
  });
  const tab = await switchTab(ctx, targetId);
  if (url === undefined) return tab;
  // A later switch won: navigating now would load `url` in that other tab.
  if (!tab.active) throw new TabError("tab_not_found", `tab ${targetId} was switched away before navigation`);
  const nav = await navigate(ctx, url);
  if (nav.receipt.outcome === "egress_refused") {
    await closeTarget(ctx, targetId, previousTargetId);
    throw new EgressRefusedError(url, nav.receipt.refusalReason ?? "origin_not_allowed", nav.receipt.detail);
  }
  return toTabInfo(ctx, await requireOwnedTarget(ctx, targetId));
}

/**
 * Makes an owned tab active; unknown, foreign or detached targets fail closed with `TabError`. Activations
 * run one at a time, so the active tab is the last one Chrome acked; none commits once `close()` began.
 */
export async function switchTab(ctx: TabState, targetId: string): Promise<Contracts.TabInfo> {
  ctx.ensureOpen();
  ctx.assertMutationAllowed("switchTab");
  const switchSeq = ctx.beginTabSwitch();
  const info = await requireOwnedTarget(ctx, targetId);
  let sessionId = ctx.tabSessions.get(targetId);
  if (!sessionId) {
    ({ sessionId } = await ctx.cdp.send<{ sessionId: string }>("Target.attachToTarget", {
      targetId,
      flatten: true,
    }));
    ctx.adoptTab(targetId, sessionId);
    await prepareTabSession(ctx, sessionId);
  }
  const attached = sessionId;
  await ctx.activateInOrder(switchSeq, async () => {
    // Chrome's ack is the commit point: a rejection propagates and leaves the active tab unchanged.
    await ctx.cdp.send("Target.activateTarget", { targetId });
    ctx.ensureOpen();
    ctx.activateTab(targetId, attached);
  });
  return toTabInfo(ctx, info);
}

/** Closes an owned tab; refuses the last one. Closing the active tab activates another. */
export async function closeTab(ctx: TabState, targetId: string): Promise<void> {
  ctx.ensureOpen();
  ctx.assertMutationAllowed("closeTab");
  await closeTarget(ctx, targetId);
}

async function closeTarget(ctx: TabState, targetId: string, fallbackTargetId?: string): Promise<void> {
  await requireOwnedTarget(ctx, targetId);
  const others = (await listTabs(ctx)).filter((t) => t.targetId !== targetId);
  const next = others.find((t) => t.targetId === fallbackTargetId) ?? others[0];
  if (!next) throw new TabError("last_tab", "refusing to close the lease's last tab");
  if (targetId === ctx.activeTargetId) await switchTab(ctx, next.targetId);
  await ctx.cdp.send("Target.closeTarget", { targetId });
  const sessionId = ctx.tabSessions.get(targetId);
  if (sessionId) ctx.detachSession(sessionId);
  // closeTarget acks before the target is gone; wait so tab lists and last-tab checks stay exact.
  for (let i = 0; i < 100; i++) {
    const gone = await ctx.cdp.send("Target.getTargetInfo", { targetId }).then(
      () => false,
      () => true,
    );
    if (gone) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function requireOwnedTarget(ctx: TabState, targetId: string): Promise<CdpTargetInfo> {
  const contextId = await ctx.ensureTabContext();
  const info = await ctx.cdp
    .send<{ targetInfo: CdpTargetInfo }>("Target.getTargetInfo", { targetId })
    .then((r) => r.targetInfo)
    .catch((error) => {
      // A fenced writer learns it was stopped, not that the tab vanished.
      if (error instanceof ActionRefusalError) throw error;
      debuglog("belljar")("control-tabs: Target metadata unavailable");
    });
  if (info?.type !== "page" || info.browserContextId !== contextId) {
    throw new TabError("tab_not_found", `no tab ${targetId} in this lease`);
  }
  return info;
}

/** Same custody as the lease's first tab: Page/Network/Fetch (never Runtime.enable) plus full identity. */
async function prepareTabSession(ctx: TabState, sessionId: string): Promise<void> {
  let profile: Contracts.RenderProfile | undefined = ctx.renderProfile;
  let identity: Identity.CoherentIdentity | undefined = ctx.identity;
  if (!profile || !identity) {
    // Fallback when control was constructed without a provider profile: seed from the active tab.
    ctx.identitySeed ??= await ctx.cdp
      .evaluateIsolated<TabIdentitySeed>(
        ctx.sessionId,
        "({ userAgent: navigator.userAgent, locale: navigator.language, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone })",
      )
      .catch(() => {
        debuglog("belljar")("control-tabs: Tab identity unavailable");
        return undefined;
      });
    const seed = ctx.identitySeed;
    profile = {
      mode: "headless-new" as const,
      ...(seed ? { locale: seed.locale, timeZone: seed.timeZone } : {}),
    };
    identity = seed
      ? Identity.buildCoherentIdentity(ctx.readiness.engineVersion, seed.userAgent, profile)
      : undefined;
  }
  const [, , , , workerOff] = await Promise.all([
    ctx.cdp.send("Page.enable", undefined, sessionId),
    ctx.ensureNetworkEnabled(sessionId),
    ctx.fetchPatterns.length > 0
      ? ctx.cdp.send("Fetch.enable", { patterns: ctx.fetchPatterns }, sessionId)
      : undefined,
    identity && profile ? Identity.applyCoherentIdentity(ctx.cdp, sessionId, identity, profile) : undefined,
    identity && profile
      ? Identity.installWorkerIdentityAutoAttach(ctx.cdp, sessionId, identity, profile)
      : undefined,
  ]);
  if (workerOff) ctx.addUnsubscriber(workerOff);
  // After the identity auto-attach above: the read-only settings must be the ones left in force.
  if (ctx.readOnly) {
    await ctx.armReadOnlyPage(sessionId);
    return;
  }
  if (ctx.secretVault) await ctx.armSocketGuard(sessionId);
  if (ctx.role === "owner") await ctx.armFrameAutoAttach(sessionId);
}

function toTabInfo(ctx: TabState, t: CdpTargetInfo): Contracts.TabInfo {
  return {
    targetId: t.targetId,
    url: redactUrl(t.url),
    title: t.title,
    active: t.targetId === ctx.activeTargetId,
    ...(t.openerId ? { openerId: t.openerId } : {}),
  };
}
