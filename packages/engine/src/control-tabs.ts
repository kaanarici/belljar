import { debuglog } from "node:util";
import type * as Contracts from "@belljar/contracts";
import { EgressRefusedError, TabError } from "@belljar/contracts";
import type { CdpTargetInfo, ControlState, TabIdentitySeed } from "./control-state.ts";
import { redactUrl } from "./egress.ts";
import * as Identity from "./identity.ts";
import { navigate } from "./navigation.ts";

/** Page targets in this lease's browser context; the attached one is `active`. */
export async function listTabs(ctx: ControlState): Promise<Contracts.TabInfo[]> {
  ctx.ensureOpen();
  const contextId = await ctx.ensureTabContext();
  const { targetInfos } = await ctx.cdp.send<{ targetInfos: CdpTargetInfo[] }>("Target.getTargets");
  return targetInfos
    .filter((t) => t.type === "page" && t.browserContextId === contextId)
    .map((t) => toTabInfo(ctx, t));
}

/** Opens a tab in the lease context with full custody; `url` goes through egress-enforced `navigate`. */
export async function openTab(ctx: ControlState, url?: string): Promise<Contracts.TabInfo> {
  ctx.ensureOpen();
  ctx.assertMutationAllowed("openTab");
  const browserContextId = await ctx.ensureTabContext();
  const previousTargetId = ctx.activeTargetId;
  const { targetId } = await ctx.cdp.send<{ targetId: string }>("Target.createTarget", {
    url: "about:blank",
    browserContextId,
  });
  let tab = await switchTab(ctx, targetId);
  if (url !== undefined) {
    const nav = await navigate(ctx, url);
    if (nav.receipt.outcome === "egress_refused") {
      await closeTarget(ctx, targetId, previousTargetId);
      throw new EgressRefusedError(
        url,
        nav.receipt.refusalReason ?? "origin_not_allowed",
        nav.receipt.detail,
      );
    }
    tab = toTabInfo(ctx, await requireOwnedTarget(ctx, targetId));
  }
  return tab;
}

/** Makes an owned tab active; unknown or foreign targets fail closed with `TabError`. */
export async function switchTab(ctx: ControlState, targetId: string): Promise<Contracts.TabInfo> {
  ctx.ensureOpen();
  ctx.assertMutationAllowed("switchTab");
  const info = await requireOwnedTarget(ctx, targetId);
  let sessionId = ctx.tabSessions.get(targetId);
  if (!sessionId) {
    const attached = await ctx.cdp.send<{ sessionId: string }>("Target.attachToTarget", {
      targetId,
      flatten: true,
    });
    sessionId = attached.sessionId;
    ctx.ownedSessions.add(sessionId);
    ctx.tabSessions.set(targetId, sessionId);
    await prepareTabSession(ctx, sessionId);
  }
  await ctx.cdp
    .send("Target.activateTarget", { targetId })
    .catch(() => debuglog("belljar")("control-tabs: Tab activation failed"));
  ctx.ensureOpen();
  if (sessionId !== ctx.sessionId) {
    const previous = ctx.sessionId;
    ctx.sessionId = sessionId;
    ctx.mainFrameId = undefined;
    ctx.lastMainDocumentStatus = undefined;
    ctx.lastMainDocumentHeaders = undefined;
    for (const listener of [...ctx.activeTabListeners]) listener(previous);
  }
  ctx.activeTargetId = targetId;
  return toTabInfo(ctx, info);
}

/** Closes an owned tab; refuses the last one. Closing the active tab activates another. */
export async function closeTab(ctx: ControlState, targetId: string): Promise<void> {
  ctx.ensureOpen();
  ctx.assertMutationAllowed("closeTab");
  await closeTarget(ctx, targetId);
}

async function closeTarget(ctx: ControlState, targetId: string, fallbackTargetId?: string): Promise<void> {
  await requireOwnedTarget(ctx, targetId);
  const others = (await listTabs(ctx)).filter((t) => t.targetId !== targetId);
  const next = others.find((t) => t.targetId === fallbackTargetId) ?? others[0];
  if (!next) throw new TabError("last_tab", "refusing to close the lease's last tab");
  if (targetId === ctx.activeTargetId) await switchTab(ctx, next.targetId);
  await ctx.cdp.send("Target.closeTarget", { targetId });
  const sessionId = ctx.tabSessions.get(targetId);
  ctx.tabSessions.delete(targetId);
  if (sessionId) ctx.ownedSessions.delete(sessionId);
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

async function requireOwnedTarget(ctx: ControlState, targetId: string): Promise<CdpTargetInfo> {
  const contextId = await ctx.ensureTabContext();
  const info = await ctx.cdp
    .send<{ targetInfo: CdpTargetInfo }>("Target.getTargetInfo", { targetId })
    .then((r) => r.targetInfo)
    .catch(() => debuglog("belljar")("control-tabs: Target metadata unavailable"));
  if (info?.type !== "page" || info.browserContextId !== contextId) {
    throw new TabError("tab_not_found", `no tab ${targetId} in this lease`);
  }
  return info;
}

/** Same custody as the lease's first tab: Page/Network/Fetch (never Runtime.enable) plus full identity. */
async function prepareTabSession(ctx: ControlState, sessionId: string): Promise<void> {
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
  if (workerOff) ctx.unsubscribers.push(workerOff);
  // After the identity auto-attach above: the read-only settings must be the ones left in force.
  if (ctx.readOnly) {
    await ctx.armReadOnlyPage(sessionId);
    return;
  }
  if (ctx.secretVault) await ctx.armSocketGuard(sessionId);
  if (ctx.role === "owner") await ctx.armFrameAutoAttach(sessionId);
}

function toTabInfo(ctx: ControlState, t: CdpTargetInfo): Contracts.TabInfo {
  return {
    targetId: t.targetId,
    url: redactUrl(t.url),
    title: t.title,
    active: t.targetId === ctx.activeTargetId,
    ...(t.openerId ? { openerId: t.openerId } : {}),
  };
}
