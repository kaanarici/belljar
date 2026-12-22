import { debuglog } from "node:util";
import type * as Contracts from "@belljar/contracts";
import { ActionRefusalError, EgressRefusedError, TabError } from "@belljar/contracts";
import { type NewTab, resume } from "./control-frames.ts";
import { pushRefusal } from "./control-network.ts";
import type { CdpTargetInfo, ControlState, TabIdentitySeed } from "./control-state.ts";
import { redactUrl } from "./egress.ts";
import * as Identity from "./identity.ts";
import { type NavigationState, navigate } from "./navigation.ts";
import * as TargetPolicy from "./target-policy.ts";

/** Tab custody: reads ownership and drives switches only through `ControlState`'s fenced transitions. */
type TabState = NavigationState &
  Pick<
    ControlState,
    | "sessionId"
    | "activeTargetId"
    | "tabSessions"
    | "ownedSessions"
    | "guardsRequests"
    | "openingTabs"
    | "networkEnabled"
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
  await rememberLook(ctx);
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
  await openedTab(ctx, targetId);
  let sessionId = ctx.tabSessions.get(targetId);
  if (!sessionId) {
    await rememberLook(ctx);
    ({ sessionId } = await ctx.cdp.send<{ sessionId: string }>("Target.attachToTarget", {
      targetId,
      flatten: true,
    }));
    if (!ctx.ownedSessions.has(sessionId)) {
      ctx.adoptTab(targetId, sessionId);
      const { rules, look } = prepareTab(ctx, sessionId, false);
      await Promise.all([rules, look]);
    }
    await openedTab(ctx, targetId);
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

/** Resolves once a tab that is just opening has everything a tab gets. */
async function openedTab(ctx: TabState, targetId: string): Promise<void> {
  for (let opening = ctx.openingTabs.get(targetId); opening; opening = ctx.openingTabs.get(targetId))
    await opening;
}

/** Without a provider profile, a new tab gets the active tab's look. Asked before opening one: see `prepareTab`. */
async function rememberLook(ctx: TabState): Promise<void> {
  if (ctx.renderProfile && ctx.identity) return;
  ctx.identitySeed ??= await ctx.cdp
    .evaluateIsolated<TabIdentitySeed>(
      ctx.sessionId,
      "({ userAgent: navigator.userAgent, locale: navigator.language, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone })",
    )
    .catch(() => {
      debuglog("belljar")("control-tabs: Tab identity unavailable");
      return undefined;
    });
}

/**
 * Same custody as the lease's first tab: Page/Network/Fetch (never Runtime.enable) plus full identity.
 *
 * A tab opened by a page is `held`: it has not begun, and with it waits the page's `window.open`, so nothing may be
 * asked of that page. Chrome answers what is in `rules` right away. What is in `look` it may answer only once the
 * tab runs, though it carries it out first, since everything is sent in this order.
 */
function prepareTab(
  ctx: TabState,
  sid: string,
  held: boolean,
): { readonly rules: Promise<unknown>; readonly look: Promise<unknown> } {
  const look: Promise<unknown>[] = [
    ctx.cdp.send("Page.enable", undefined, sid),
    ctx.ensureNetworkEnabled(sid),
  ];
  const rules: Promise<unknown>[] = [];
  // Or the socket rules would wait for that answer.
  if (held) ctx.networkEnabled.add(sid);
  if (ctx.fetchPatterns.length > 0)
    rules.push(ctx.cdp.send("Fetch.enable", { patterns: ctx.fetchPatterns }, sid));
  if (ctx.readOnly || ctx.secretVault) rules.push(ctx.armSocketGuard(sid));
  if (ctx.readOnly) look.push(ctx.cdp.send("Network.setBypassServiceWorker", { bypass: true }, sid));
  if (ctx.renderProfile && ctx.identity)
    look.push(Identity.applyCoherentIdentity(ctx.cdp, sid, ctx.identity, ctx.renderProfile));
  else if (ctx.identitySeed) {
    const { userAgent, locale, timeZone } = ctx.identitySeed;
    const profile = { mode: "headless-new" as const, locale, timeZone };
    const identity = Identity.buildCoherentIdentity(ctx.readiness.engineVersion, userAgent, profile);
    look.push(Identity.applyCoherentIdentity(ctx.cdp, sid, identity, profile));
    look.push(
      Identity.installWorkerIdentityAutoAttach(ctx.cdp, sid, identity, profile).then((off) =>
        ctx.addUnsubscriber(off),
      ),
    );
  }
  // After the identity auto-attach above: this one must be the one left in force.
  if (ctx.guardsRequests)
    rules.push(ctx.cdp.send("Target.setAutoAttach", TargetPolicy.CHILD_AUTO_ATTACH, sid));
  else if (ctx.role === "owner") rules.push(ctx.armFrameAutoAttach(sid));
  return { rules: Promise.all(rules), look: Promise.all(look) };
}

/**
 * Takes on a tab that opened in this lease: by a page, by `openTab`, or before this control held new tabs. One that
 * waits begins only once the rules of the lease hold for it. Where they cannot, a guarded lease closes it.
 */
export async function adoptOpenedTab(
  ctx: ControlState,
  sid: string,
  { targetId, byPage }: NewTab,
  waiting: boolean,
): Promise<void> {
  ctx.adoptTab(targetId, sid);
  if (byPage && !ctx.earlierClosed) ctx.blankPopups.set(sid, targetId);
  const { rules, look } = prepareTab(ctx, sid, waiting);
  const looks = look.catch((error: unknown) => {
    debuglog("belljar")(`control-tabs: New tab keeps part of Chrome's own look: ${String(error)}`);
  });
  try {
    await rules;
  } catch (error) {
    // One that closed itself meanwhile needs nothing.
    if (ctx.closed || !ctx.ownedSessions.has(sid)) return;
    debuglog("belljar")(`control-tabs: New tab could not be guarded: ${String(error)}`);
    if (ctx.guardsRequests) return refuseTab(ctx, targetId);
  }
  if (waiting) await resume(ctx, sid);
  const opened: Promise<unknown> = looks.finally(() => {
    if (ctx.openingTabs.get(targetId) === opened) ctx.openingTabs.delete(targetId);
  });
  ctx.openingTabs.set(targetId, opened);
}

/**
 * Closes popups from before the guard that have not been seen to load a page of their own, whatever their address says.
 * Until they do, they send through their opener's connection, which cannot be put under the browser's own rules any
 * more, and the opener's end when it closes.
 */
export async function closeEarlierPopups(ctx: ControlState): Promise<void> {
  for (const [sid, targetId] of ctx.blankPopups) {
    if (!ctx.isOpen(sid)) continue;
    noteClosed(ctx, targetId, "");
    try {
      // The session goes on in an empty tab when this is all that is left of it.
      if ((await listTabs(ctx)).every((tab) => tab.targetId === targetId)) await openTab(ctx);
      await closeTarget(ctx, targetId);
    } catch (error) {
      // One that has just closed itself needs nothing.
      if (ctx.isOpen(sid)) throw error;
    }
  }
  ctx.blankPopups.clear();
}

function noteClosed(ctx: ControlState, targetId: string, url: string): void {
  pushRefusal(ctx, {
    requestId: targetId,
    method: "GET",
    url: url || "about:blank",
    resourceType: "document",
    blockedReason: "new_tab_closed",
    requestHeaders: undefined,
  });
}

async function refuseTab(ctx: ControlState, targetId: string): Promise<void> {
  const url = await ctx.cdp
    .send<{ targetInfo?: CdpTargetInfo }>("Target.getTargetInfo", { targetId })
    .then(({ targetInfo }) => targetInfo?.url ?? "")
    .catch(() => "");
  noteClosed(ctx, targetId, url);
  await ctx.cdp
    .send("Target.closeTarget", { targetId })
    .catch(() => debuglog("belljar")("control-tabs: Refused tab had closed"));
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
