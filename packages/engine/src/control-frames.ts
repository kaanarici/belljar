import { debuglog } from "node:util";
import type * as Contracts from "@belljar/contracts";
import { CdpProtocolError } from "./cdp.ts";
import { pushRefusal } from "./control-network.ts";
import type { CdpTargetInfo, ControlState, FrameRecord, HeldWorker } from "./control-state.ts";
import { redactUrl } from "./egress.ts";
import { applyChildTargetIdentity } from "./identity.ts";
import * as TargetPolicy from "./target-policy.ts";

type Quad = readonly number[];

function quadRect(quad: Quad | undefined): { x: number; y: number; width: number; height: number } | null {
  if (!quad || quad.length < 8) return null;
  const xs = [quad[0], quad[2], quad[4], quad[6]].map(Number);
  const ys = [quad[1], quad[3], quad[5], quad[7]].map(Number);
  if (![...xs, ...ys].every(Number.isFinite)) return null;
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
}

/** Child-target custody: tracks OOPIFs and workers and arms each one before it may run. */
type ChildState = Pick<
  ControlState,
  | "cdp"
  | "ownedSessions"
  | "childSessions"
  | "workerSessions"
  | "heldWorkers"
  | "heldSessions"
  | "earlyWorkers"
  | "runnableScripts"
  | "armWorkerFetch"
  | "browserFetch"
  | "guardsRequests"
  | "role"
  | "frames"
  | "nextFrameIndex"
  | "identity"
  | "renderProfile"
  | "readOnly"
  | "hasExtensions"
  | "pendingChildArms"
  | "interceptsEveryRequest"
  | "fetchPatterns"
  | "sessionId"
  | "mainFrame"
  | "ensureTabContext"
  | "armSocketGuard"
  | "armFrameAutoAttach"
  | "addUnsubscriber"
  | "ensureOpen"
  | "assertMutationAllowed"
>;

type TargetInfo =
  | { type?: unknown; targetId?: unknown; browserContextId?: unknown; url?: unknown; openerId?: unknown }
  | undefined;

export interface NewTab {
  readonly targetId: string;
  /** Opened by a page. Chrome says so only while that page is there. */
  readonly byPage: boolean;
}

export const resume = (ctx: Pick<ControlState, "cdp">, sid: string) =>
  ctx.cdp
    .send("Runtime.runIfWaitingForDebugger", undefined, sid)
    .catch(() => debuglog("belljar")("control-frames: Child resume failed"));

const HELD_WORKERS = TargetPolicy.BROWSER_WORKER_TARGET_TYPES;
/** One of an extension. Those of the session's own begin with Fetch on, so any other is part of Chrome, not a page's. */
const ofExtension = (url: unknown): boolean => String(url).startsWith("chrome-extension:");

/** What to do with a target as it starts, decided when Chrome reports it: later the browser's Fetch may be on. */
interface Start {
  /** A shared or service worker whose requests pause on the browser's own session. */
  readonly held?: HeldWorker;
  /** One that began before that was on. It must not run while requests are guarded; `closeEarlierWorkers` closes it. */
  readonly early?: boolean;
}

function startOf(ctx: ChildState, sid: string, info: TargetInfo, waiting: boolean): Start {
  const { type, targetId } = info ?? {};
  if (!HELD_WORKERS.has(String(type)) || typeof targetId !== "string") return {};
  const extension = ofExtension(info?.url);
  const script = type === "service_worker" && !extension ? String(info?.url) : undefined;
  if (script && !ctx.interceptsEveryRequest) ctx.runnableScripts.add(script);
  if (!waiting || !ctx.browserFetch) {
    if (extension) return {};
    ctx.earlyWorkers.set(targetId, [...(ctx.earlyWorkers.get(targetId) ?? []), sid]);
    return { early: waiting };
  }
  const held = ctx.heldWorkers.get(targetId) ?? { sessionId: sid, ...(script ? { script } : {}) };
  ctx.heldWorkers.set(targetId, held);
  ctx.heldSessions.add(sid);
  return { held };
}

/**
 * Closes every shared and service worker of this lease that began before Fetch was on for the browser. Chrome may
 * never apply a pause to such a worker's own session, and does not say. Resolves once they are gone.
 */
export async function closeEarlierWorkers(ctx: ControlState): Promise<void> {
  const earlier = async () => {
    const { targetInfos } = await ctx.cdp.send<{ targetInfos?: CdpTargetInfo[] }>("Target.getTargets");
    const found = (targetInfos ?? []).filter(
      (t) => HELD_WORKERS.has(t.type) && !ofExtension(t.url) && !ctx.heldWorkers.has(t.targetId),
    );
    if (found.length === 0 || ctx.hasExtensions) return found;
    const contextId = await ctx.ensureTabContext();
    return found.filter((t) => t.browserContextId === contextId);
  };
  let left = await earlier();
  for (const { targetId, type, url } of left) {
    // Either fails for one that has just ended by itself. What counts is that Chrome no longer lists it, and it lists
    // a closed worker for as long as anything is attached to it.
    const quietly = (method: string, params: Record<string, unknown>) =>
      ctx.cdp.send(method, params).catch(() => debuglog("belljar")(`control-frames: ${method} failed`));
    await quietly("Target.closeTarget", { targetId });
    for (const sessionId of ctx.earlyWorkers.get(targetId) ?? [])
      await quietly("Target.detachFromTarget", { sessionId });
    pushRefusal(ctx, {
      requestId: targetId,
      method: "GET",
      url,
      resourceType: "other",
      blockedReason: `${type}_closed`,
      requestHeaders: undefined,
    });
  }
  for (let i = 0; left.length > 0; i++) {
    if (i === 100) throw new Error(`${left.length} worker(s) from before the guard could not be closed`);
    if (i > 0) await new Promise((resolve) => setTimeout(resolve, 20));
    left = await earlier();
  }
}

/**
 * Applies identity to a paused child, arms it, then resumes it. With `guard`, the child gets its own socket
 * rules and (except dedicated workers, whose requests pause on the page's Fetch) its own Fetch gate, and a
 * failed arm leaves it paused (fail closed). Read-only iframes must hold their own children too.
 *
 * While requests are guarded, a shared or service worker only runs if the browser's own Fetch was on before it began.
 */
function admitChild(
  ctx: ChildState,
  sid: string,
  type: string,
  { held, early }: Start,
  guard?: {
    patterns: readonly unknown[];
    strictFrames?: boolean;
    socketGuard?: boolean;
    failClosed?: boolean;
  },
): Promise<void> {
  ctx.childSessions.add(sid);
  if (early && ctx.guardsRequests) return Promise.resolve();
  if (type === "worker" || type === "shared_worker" || type === "service_worker") ctx.workerSessions.add(sid);
  if (ctx.identity && ctx.renderProfile) {
    applyChildTargetIdentity(ctx.cdp, sid, type, ctx.identity, ctx.renderProfile);
  }
  const arm: Array<Promise<unknown>> = [];
  if (guard) {
    // A new service worker answers only once its script has loaded, which it never does here: it is refused.
    const refused = held?.script !== undefined && !ctx.runnableScripts.has(held.script);
    if (guard.socketGuard && !refused) arm.push(ctx.armSocketGuard(sid));
    if (type !== "worker" && !held) arm.push(ctx.cdp.send("Fetch.enable", { patterns: guard.patterns }, sid));
  }
  if (held) arm.push(ctx.armWorkerFetch());
  if (type === "iframe" || type === "page" || type === "background_page") {
    arm.push(
      guard?.strictFrames
        ? ctx.cdp.send("Target.setAutoAttach", TargetPolicy.CHILD_AUTO_ATTACH, sid)
        : ctx.armFrameAutoAttach(sid),
    );
  } else if (type === "worker" || type === "shared_worker") {
    arm.push(
      ctx.cdp
        .send("Target.setAutoAttach", TargetPolicy.WORKER_NESTED_AUTO_ATTACH, sid)
        .catch(() => debuglog("belljar")("control-frames: Worker auto-attach failed")),
    );
  }
  const tracked: Promise<void> = Promise.all(arm).then(
    () => {
      void resume(ctx, sid);
    },
    () => {
      if (!guard?.failClosed && !held) void resume(ctx, sid);
    },
  );
  ctx.pendingChildArms.add(tracked);
  void tracked.finally(() => {
    ctx.pendingChildArms.delete(tracked);
  });
  return tracked;
}

/** Records and arms out-of-process iframes and workers under lease tabs so snapshots and acts can reach them. */
export function installChildTargets(ctx: ChildState): void {
  const off = ctx.cdp.on("Target.attachedToTarget", (params, parentSid) => {
    if (parentSid === undefined || (!ctx.ownedSessions.has(parentSid) && !ctx.childSessions.has(parentSid))) {
      return;
    }
    const info = params.targetInfo as TargetInfo;
    const childSid = typeof params.sessionId === "string" ? params.sessionId : undefined;
    const type = info?.type;
    if (!childSid || typeof type !== "string" || !TargetPolicy.CHILD_TARGET_TYPES.has(type)) return;
    // Only the owner's control holds the browser's own session.
    if (HELD_WORKERS.has(type) && ctx.role !== "owner") return;
    if (type === "iframe" && typeof info?.targetId === "string") {
      ctx.frames.set(childSid, {
        frameIndex: ctx.nextFrameIndex++,
        frameId: info.targetId,
        sessionId: childSid,
        parentSessionId: parentSid,
        url: typeof info.url === "string" ? info.url : "",
      });
    }
    const guard = ctx.readOnly
      ? {
          patterns: TargetPolicy.REQUEST_HOOK_PATTERNS,
          strictFrames: true,
          socketGuard: true,
          failClosed: true,
        }
      : ctx.fetchPatterns.length > 0
        ? {
            patterns: ctx.fetchPatterns,
            socketGuard: ctx.interceptsEveryRequest,
            failClosed: ctx.interceptsEveryRequest,
          }
        : undefined;
    admitChild(ctx, childSid, type, startOf(ctx, childSid, info, params.waitingForDebugger === true), guard);
  });
  ctx.addUnsubscriber(off);
}

/**
 * Arms browser-level shared/service workers (and, on single-use extension leases, extension workers and
 * default-context pages) with Fetch and socket rules before releasing them. The lease's own new tabs go to `adoptTab`.
 */
export function installBrowserGuard(
  ctx: ControlState,
  adoptTab: (sessionId: string, tab: NewTab, waiting: boolean) => Promise<void>,
  preAttached: readonly {
    readonly sessionId: string;
    readonly targetInfo: Record<string, unknown>;
    readonly waitingForDebugger?: boolean;
  }[] = [],
): void {
  const allowedTypes = ctx.hasExtensions
    ? TargetPolicy.EXTENSION_TARGET_TYPES
    : TargetPolicy.BROWSER_TARGET_TYPES;
  const seenSessions = new Set<string>();
  const handleTarget = (childSid: string, info: TargetInfo, waitingForDebugger: boolean): void => {
    const type = info?.type;
    if (!childSid || typeof type !== "string" || !allowedTypes.has(type)) return;
    if (seenSessions.has(childSid)) return;
    seenSessions.add(childSid);
    const start = startOf(ctx, childSid, info, waitingForDebugger);
    const guard = ctx.readOnly
      ? {
          patterns: TargetPolicy.REQUEST_HOOK_PATTERNS,
          strictFrames: true,
          socketGuard: true,
          failClosed: true,
        }
      : ctx.fetchPatterns.length > 0
        ? {
            patterns: ctx.fetchPatterns,
            socketGuard: ctx.interceptsEveryRequest,
            failClosed: ctx.interceptsEveryRequest,
          }
        : undefined;
    const tracked: Promise<void> = ctx.ensureTabContext().then(
      (contextId) => {
        if (type === "page") {
          if (ctx.ownedSessions.has(childSid)) return;
          const targetId = String(info?.targetId);
          if (info?.browserContextId === contextId) {
            if (!ctx.tabSessions.has(targetId))
              return adoptTab(childSid, { targetId, byPage: Boolean(info?.openerId) }, waitingForDebugger);
          } else if (ctx.hasExtensions) return admitChild(ctx, childSid, type, start, guard);
          // This tab has a session already, or is another lease's.
          return (waitingForDebugger ? resume(ctx, childSid) : Promise.resolve())
            .then(() => ctx.cdp.send("Target.detachFromTarget", { sessionId: childSid }))
            .then(
              () => {},
              () => debuglog("belljar")("control-frames: Duplicate page detach failed"),
            );
        }
        // Single-use extension Chrome processes host only one lease; spanning extension SWs live in the default context.
        if (ctx.hasExtensions || info?.browserContextId === contextId) {
          return admitChild(ctx, childSid, type, start, guard);
        }
      },
      // Identity-only sessions must not strand a worker paused; with a vault or hooks, stay paused (fail closed).
      () => {
        if (!guard) void resume(ctx, childSid);
      },
    );
    ctx.pendingChildArms.add(tracked);
    // Noted at once, so that whoever opened this tab finds it.
    const opening =
      type === "page" && !ctx.tabSessions.has(String(info?.targetId)) ? String(info?.targetId) : "";
    if (opening) ctx.openingTabs.set(opening, tracked);
    void tracked.finally(() => {
      ctx.pendingChildArms.delete(tracked);
      if (ctx.openingTabs.get(opening) === tracked) ctx.openingTabs.delete(opening);
    });
  };
  const off = ctx.cdp.on("Target.attachedToTarget", (params, parentSid) => {
    if (parentSid !== undefined) return;
    const childSid = typeof params.sessionId === "string" ? params.sessionId : undefined;
    if (!childSid) return;
    handleTarget(childSid, params.targetInfo as TargetInfo, params.waitingForDebugger === true);
  });
  ctx.addUnsubscriber(off);
  for (const entry of preAttached) {
    handleTarget(entry.sessionId, entry.targetInfo as TargetInfo, entry.waitingForDebugger === true);
  }
}

function frameByIndex(ctx: ChildState, frameIndex: number): FrameRecord {
  for (const frame of ctx.frames.values()) if (frame.frameIndex === frameIndex) return frame;
  throw new Error(`unknown cross-origin frame index ${frameIndex}`);
}

/** Border and content boxes of `frame`'s `<iframe>` in its parent's viewport (optionally scrolled into view). */
async function frameOwnerBoxes(
  ctx: ChildState,
  frame: FrameRecord,
  scroll: boolean,
): Promise<{ border: ReturnType<typeof quadRect>; content: ReturnType<typeof quadRect> }> {
  const owner = await ctx.cdp.send<{ backendNodeId?: number }>(
    "DOM.getFrameOwner",
    { frameId: frame.frameId },
    frame.parentSessionId,
  );
  if (typeof owner.backendNodeId !== "number") throw new Error("frame owner not found");
  if (scroll) {
    await ctx.cdp
      .send("DOM.scrollIntoViewIfNeeded", { backendNodeId: owner.backendNodeId }, frame.parentSessionId)
      .catch(() => debuglog("belljar")("control-frames: Frame scroll failed"));
  }
  const box = await ctx.cdp.send<{ model?: { border?: Quad; content?: Quad } }>(
    "DOM.getBoxModel",
    { backendNodeId: owner.backendNodeId },
    frame.parentSessionId,
  );
  return { border: quadRect(box.model?.border), content: quadRect(box.model?.content) };
}

/** The tab session a frame ultimately belongs to. In-process frames name their own session as parent. */
function frameTabSession(ctx: ChildState, frame: FrameRecord): string {
  let sid = frame.parentSessionId;
  for (let depth = 0; depth < 16; depth++) {
    const parent = ctx.frames.get(sid);
    if (!parent) return sid;
    sid = parent.parentSessionId;
  }
  return sid;
}

interface FrameTreeNode {
  frame: { id: string; url?: string; securityOrigin?: string };
  childFrames?: FrameTreeNode[];
}

/** OOPIF records are keyed by their own session id; in-process frames by `sessionId::frameId`. */
const isOopifEntry = ([key, frame]: [string, FrameRecord]) => key === frame.sessionId;

/**
 * Chrome keeps same-site cross-origin iframes (another port on the same host) in the parent's process, so no
 * OOPIF target attaches for them. Registers every in-process child whose origin differs from its parent's,
 * under the active tab and its OOPIFs, keeping known frames' indexes and pruning frames that are gone.
 */
async function syncInProcessFrames(ctx: ChildState): Promise<void> {
  const oopifs = [...ctx.frames].filter(isOopifEntry);
  const oopifFrameIds = new Set(oopifs.map(([, f]) => f.frameId));
  const roots: Array<{ sid: string; owner?: string }> = [{ sid: ctx.sessionId }];
  for (const [sid, f] of oopifs)
    if (frameTabSession(ctx, f) === ctx.sessionId) roots.push({ sid, owner: f.frameId });
  await Promise.all(
    roots.map(async ({ sid, owner }) => {
      const tree = await ctx.cdp
        .send<{ frameTree?: FrameTreeNode }>("Page.getFrameTree", undefined, sid)
        .catch(() => debuglog("belljar")("control-frames: Frame tree unavailable"));
      if (!tree?.frameTree) return;
      const seen = new Set<string>();
      const visit = (node: FrameTreeNode, ownerFrameId: string | undefined) => {
        for (const child of node.childFrames ?? []) {
          const { id, url, securityOrigin } = child.frame;
          const crossOrigin = Boolean(securityOrigin) && securityOrigin !== node.frame.securityOrigin;
          if (!crossOrigin || oopifFrameIds.has(id)) {
            visit(child, ownerFrameId);
            continue;
          }
          const key = `${sid}::${id}`;
          seen.add(key);
          const frameIndex = ctx.frames.get(key)?.frameIndex ?? ctx.nextFrameIndex++;
          const parent = ownerFrameId === undefined ? {} : { parentFrameId: ownerFrameId };
          ctx.frames.set(key, {
            frameIndex,
            frameId: id,
            sessionId: sid,
            parentSessionId: sid,
            ...parent,
            url: url ?? "",
          });
          visit(child, id);
        }
      };
      visit(tree.frameTree, owner);
      for (const entry of ctx.frames) {
        if (!isOopifEntry(entry) && entry[1].sessionId === sid && !seen.has(entry[0]))
          ctx.frames.delete(entry[0]);
      }
    }),
  );
}

/** Cross-origin frames under the active tab, out-of-process and same-site in-process alike. */
export async function listFrameTargets(ctx: ChildState): Promise<Contracts.FrameTargetInfo[]> {
  ctx.ensureOpen();
  await syncInProcessFrames(ctx);
  const indexBySession = new Map([...ctx.frames].filter(isOopifEntry).map(([sid, f]) => [sid, f.frameIndex]));
  const indexByFrame = new Map([...ctx.frames.values()].map((f) => [f.frameId, f.frameIndex]));
  const active = [...ctx.frames.values()].filter((f) => frameTabSession(ctx, f) === ctx.sessionId);
  return Promise.all(
    active.map(async (frame) => {
      const boxes = await frameOwnerBoxes(ctx, frame, false).catch(() => {
        debuglog("belljar")("control-frames: Frame bounds unavailable");
        return null;
      });
      const parentFrameIndex =
        frame.parentFrameId === undefined
          ? indexBySession.get(frame.parentSessionId)
          : indexByFrame.get(frame.parentFrameId);
      return {
        frameIndex: frame.frameIndex,
        url: redactUrl(frame.url),
        ...(parentFrameIndex !== undefined ? { parentFrameIndex } : {}),
        ...(boxes?.border ? { ownerRect: boxes.border } : {}),
      };
    }),
  );
}

export async function evaluateIsolatedInFrame<T = unknown>(
  ctx: ChildState,
  frameIndex: number,
  expression: string,
): Promise<T> {
  ctx.ensureOpen();
  ctx.assertMutationAllowed("evaluateIsolated");
  const frame = frameByIndex(ctx, frameIndex);
  return ctx.cdp.evaluateIsolated<T>(frame.sessionId, expression, frame.frameId);
}

export async function frameViewportOrigin(
  ctx: ChildState,
  frameIndex: number,
): Promise<{ x: number; y: number }> {
  ctx.ensureOpen();
  const chain: FrameRecord[] = [];
  for (let frame: FrameRecord | undefined = frameByIndex(ctx, frameIndex); frame; ) {
    chain.unshift(frame);
    frame = ctx.frames.get(frame.parentSessionId);
    if (chain.length > 8) throw new Error("cross-origin frame chain too deep");
  }
  let x = 0;
  let y = 0;
  for (const frame of chain) {
    const { content } = await frameOwnerBoxes(ctx, frame, true);
    if (!content) throw new Error(`cross-origin frame ${frame.frameIndex} has no layout box`);
    x += content.x;
    y += content.y;
  }
  return { x, y };
}

export async function setFileInputFiles(
  ctx: ChildState,
  elementExpression: string,
  files: readonly string[],
  frameIndex?: number,
): Promise<boolean> {
  ctx.ensureOpen();
  ctx.assertMutationAllowed("DOM.setFileInputFiles");
  const frame = frameIndex === undefined ? undefined : frameByIndex(ctx, frameIndex);
  const sessionId = frame?.sessionId ?? ctx.sessionId;
  const frameId = frame?.frameId ?? (await ctx.mainFrame());
  const evaluate = async () =>
    ctx.cdp.send<{ result?: { objectId?: string; subtype?: string } }>(
      "Runtime.evaluate",
      {
        expression: elementExpression,
        contextId: await ctx.cdp.getOrCreateIsolatedWorld(sessionId, frameId),
        returnByValue: false,
      },
      sessionId,
    );
  const evaluated = await evaluate().catch((error: unknown) => {
    // A navigation discards the cached isolated world; recreate it once.
    if (!(error instanceof CdpProtocolError && error.message.includes("Cannot find context"))) throw error;
    ctx.cdp.clearIsolatedWorlds(sessionId);
    return evaluate();
  });
  const objectId = evaluated.result?.subtype === "node" ? evaluated.result.objectId : undefined;
  if (!objectId) return false;
  try {
    await ctx.cdp.send("DOM.setFileInputFiles", { files: [...files], objectId }, sessionId);
    return true;
  } finally {
    void ctx.cdp
      .send("Runtime.releaseObject", { objectId }, sessionId)
      .catch(() => debuglog("belljar")("control-frames: Object release failed"));
  }
}
