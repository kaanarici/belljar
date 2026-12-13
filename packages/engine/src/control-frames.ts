import { debuglog } from "node:util";
import type * as Contracts from "@belljar/contracts";
import { CdpProtocolError } from "./cdp.ts";
import type { ControlState, FrameRecord } from "./control-state.ts";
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

export function installReadOnlyChildGuard(ctx: ControlState): void {
  const childTypes: ReadonlySet<string> = new Set(TargetPolicy.READ_ONLY_CHILD_TARGET_TYPES);
  const offAttach = ctx.cdp.on("Target.attachedToTarget", (params, parentSid) => {
    if (parentSid === undefined) return;
    if (
      !ctx.ownedSessions.has(parentSid) &&
      !ctx.childSessions.has(parentSid) &&
      !ctx.workerSessions.has(parentSid)
    ) {
      return;
    }
    const childSid = typeof params.sessionId === "string" ? params.sessionId : undefined;
    const type = (params.targetInfo as { type?: unknown } | undefined)?.type;
    if (!childSid || typeof type !== "string" || !childTypes.has(type)) return;
    ctx.childSessions.add(childSid);
    if (type === "worker") ctx.workerSessions.add(childSid);
    if (ctx.identity && ctx.renderProfile) {
      applyChildTargetIdentity(ctx.cdp, childSid, type, ctx.identity, ctx.renderProfile);
    }
    const guard: Array<Promise<unknown>> = [];
    // Dedicated workers' requests pause on the page's Fetch, but their sockets need their own rules.
    guard.push(ctx.armSocketGuard(childSid));
    if (type !== "worker") {
      guard.push(ctx.cdp.send("Fetch.enable", { patterns: TargetPolicy.REQUEST_HOOK_PATTERNS }, childSid));
    }
    if (type === "iframe") {
      guard.push(ctx.cdp.send("Target.setAutoAttach", TargetPolicy.READ_ONLY_CHILD_AUTO_ATTACH, childSid));
    } else if (type === "worker") {
      guard.push(
        ctx.cdp
          .send("Target.setAutoAttach", TargetPolicy.WORKER_NESTED_AUTO_ATTACH, childSid)
          .catch(() => debuglog("belljar")("control-frames: Worker auto-attach failed")),
      );
    }
    void Promise.all(guard).then(
      () =>
        ctx.cdp
          .send("Runtime.runIfWaitingForDebugger", undefined, childSid)
          .catch(() => debuglog("belljar")("control-frames: Worker resume failed")),
      () => {},
    );
  });
  const offDetach = ctx.cdp.on("Target.detachedFromTarget", (params) => {
    if (typeof params.sessionId !== "string") return;
    ctx.childSessions.delete(params.sessionId);
    ctx.workerSessions.delete(params.sessionId);
    ctx.socketRules.delete(params.sessionId);
    ctx.networkEnabled.delete(params.sessionId);
  });
  ctx.unsubscribers.push(offAttach, offDetach);
}

/**
 * Arms the browser-level shared and service workers of this lease's context (Fetch and socket rules), then
 * releases them. A worker from another context stays paused for its own control (fail closed).
 */
export function installBrowserWorkerGuard(ctx: ControlState): void {
  const off = ctx.cdp.on("Target.attachedToTarget", (params, parentSid) => {
    if (parentSid !== undefined) return;
    const info = params.targetInfo as { type?: unknown; browserContextId?: unknown } | undefined;
    const childSid = typeof params.sessionId === "string" ? params.sessionId : undefined;
    if (
      !childSid ||
      typeof info?.type !== "string" ||
      !TargetPolicy.BROWSER_WORKER_TARGET_TYPES.has(info.type)
    )
      return;
    void ctx
      .ensureTabContext()
      .then(async (contextId) => {
        if (info.browserContextId !== contextId) return;
        ctx.childSessions.add(childSid);
        if (info.type === "shared_worker") ctx.workerSessions.add(childSid);
        if (ctx.identity && ctx.renderProfile) {
          applyChildTargetIdentity(ctx.cdp, childSid, info.type as string, ctx.identity, ctx.renderProfile);
        }
        if (ctx.interceptsEveryRequest) {
          await Promise.all([
            ctx.armSocketGuard(childSid),
            ctx.cdp.send("Fetch.enable", { patterns: ctx.fetchPatterns }, childSid),
          ]);
        }
        if (info.type === "shared_worker") {
          await ctx.cdp
            .send("Target.setAutoAttach", TargetPolicy.WORKER_NESTED_AUTO_ATTACH, childSid)
            .catch(() => debuglog("belljar")("control-frames: Shared worker auto-attach failed"));
        }
        await ctx.cdp.send("Runtime.runIfWaitingForDebugger", undefined, childSid);
      })
      .catch(() => {
        // Identity-only sessions must not strand a worker paused; with a vault or hooks, stay paused (fail closed).
        if (!ctx.interceptsEveryRequest) {
          void ctx.cdp
            .send("Runtime.runIfWaitingForDebugger", undefined, childSid)
            .catch(() => debuglog("belljar")("control-frames: Worker resume failed"));
        }
      });
  });
  ctx.unsubscribers.push(off);
}

/** Records out-of-process iframes under lease tabs (any policy) so snapshots and acts can reach them. */
export function installFrameTracking(ctx: ControlState): void {
  const offAttach = ctx.cdp.on("Target.attachedToTarget", (params, parentSid) => {
    if (parentSid === undefined) return;
    if (
      !ctx.ownedSessions.has(parentSid) &&
      !ctx.frames.has(parentSid) &&
      !ctx.workerSessions.has(parentSid)
    ) {
      return;
    }
    const info = params.targetInfo as { type?: unknown; targetId?: unknown; url?: unknown } | undefined;
    const childSid = typeof params.sessionId === "string" ? params.sessionId : undefined;
    const type = info?.type;
    if (!childSid || typeof type !== "string" || !TargetPolicy.FRAME_CHILD_TARGET_TYPES.has(type)) return;
    if (type === "worker") ctx.workerSessions.add(childSid);
    if (type === "iframe" && typeof info?.targetId === "string") {
      ctx.frames.set(childSid, {
        frameIndex: ctx.nextFrameIndex++,
        frameId: info.targetId,
        sessionId: childSid,
        parentSessionId: parentSid,
        url: typeof info.url === "string" ? info.url : "",
      });
    }
    if (ctx.identity && ctx.renderProfile) {
      applyChildTargetIdentity(ctx.cdp, childSid, type, ctx.identity, ctx.renderProfile);
    }
    if (ctx.readOnly) return; // the read-only child guard arms (and releases) these sessions itself
    if (!ctx.secretVault) {
      if (type === "iframe") {
        void ctx.armFrameAutoAttach(childSid).finally(() => {
          if (params.waitingForDebugger) {
            void ctx.cdp
              .send("Runtime.runIfWaitingForDebugger", undefined, childSid)
              .catch(() => debuglog("belljar")("control-frames: Child resume failed"));
          }
        });
      } else if (type === "worker") {
        void ctx.cdp
          .send("Target.setAutoAttach", TargetPolicy.WORKER_NESTED_AUTO_ATTACH, childSid)
          .catch(() => debuglog("belljar")("control-frames: Child initialization failed"))
          .finally(() => {
            if (params.waitingForDebugger) {
              void ctx.cdp
                .send("Runtime.runIfWaitingForDebugger", undefined, childSid)
                .catch(() => debuglog("belljar")("control-frames: Child resume failed"));
            }
          });
      } else if (params.waitingForDebugger) {
        void ctx.cdp
          .send("Runtime.runIfWaitingForDebugger", undefined, childSid)
          .catch(() => debuglog("belljar")("control-frames: Child resume failed"));
      }
      return;
    }
    // The child is paused (FRAME_AUTO_ATTACH): the tripwire must see its own requests from the first
    // one, not only its parent's. Dedicated workers' requests pause on the parent's Fetch, but their
    // sockets need their own rules. A failed arm leaves the child paused (fail closed).
    ctx.childSessions.add(childSid);
    const arm: Array<Promise<unknown>> = [ctx.armSocketGuard(childSid)];
    if (type !== "worker") {
      arm.push(ctx.cdp.send("Fetch.enable", { patterns: ctx.fetchPatterns }, childSid));
    }
    if (type === "iframe") arm.push(ctx.armFrameAutoAttach(childSid));
    else if (type === "worker") {
      arm.push(
        ctx.cdp
          .send("Target.setAutoAttach", TargetPolicy.WORKER_NESTED_AUTO_ATTACH, childSid)
          .catch(() => debuglog("belljar")("control-frames: Worker auto-attach failed")),
      );
    }
    void Promise.all(arm).then(
      () =>
        ctx.cdp
          .send("Runtime.runIfWaitingForDebugger", undefined, childSid)
          .catch(() => debuglog("belljar")("control-frames: Child resume failed")),
      () => {},
    );
  });
  const offDetach = ctx.cdp.on("Target.detachedFromTarget", (params) => {
    if (typeof params.sessionId !== "string") return;
    ctx.frames.delete(params.sessionId);
    ctx.workerSessions.delete(params.sessionId);
    if (!ctx.readOnly) {
      ctx.childSessions.delete(params.sessionId);
      ctx.socketRules.delete(params.sessionId);
      ctx.networkEnabled.delete(params.sessionId);
    }
  });
  ctx.unsubscribers.push(offAttach, offDetach);
}

function frameByIndex(ctx: ControlState, frameIndex: number): FrameRecord {
  for (const frame of ctx.frames.values()) if (frame.frameIndex === frameIndex) return frame;
  throw new Error(`unknown cross-origin frame index ${frameIndex}`);
}

/** Border and content boxes of `frame`'s `<iframe>` in its parent's viewport (optionally scrolled into view). */
async function frameOwnerBoxes(
  ctx: ControlState,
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

/** The tab session a frame ultimately belongs to. */
function frameTabSession(ctx: ControlState, frame: FrameRecord): string {
  let sid = frame.parentSessionId;
  for (let depth = 0; depth < 16; depth++) {
    const parent = ctx.frames.get(sid);
    if (!parent) return sid;
    sid = parent.parentSessionId;
  }
  return sid;
}

/** Cross-origin frames under the active tab. */
export async function listFrameTargets(ctx: ControlState): Promise<Contracts.FrameTargetInfo[]> {
  ctx.ensureOpen();
  const indexBySession = new Map([...ctx.frames.values()].map((f) => [f.sessionId, f.frameIndex]));
  const active = [...ctx.frames.values()].filter((f) => frameTabSession(ctx, f) === ctx.sessionId);
  return Promise.all(
    active.map(async (frame) => {
      const boxes = await frameOwnerBoxes(ctx, frame, false).catch(() => {
        debuglog("belljar")("control-frames: Frame bounds unavailable");
        return null;
      });
      const parentFrameIndex = indexBySession.get(frame.parentSessionId);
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
  ctx: ControlState,
  frameIndex: number,
  expression: string,
): Promise<T> {
  ctx.ensureOpen();
  ctx.assertMutationAllowed("evaluateIsolated");
  const frame = frameByIndex(ctx, frameIndex);
  return ctx.cdp.evaluateIsolated<T>(frame.sessionId, expression, frame.frameId);
}

export async function frameViewportOrigin(
  ctx: ControlState,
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
  ctx: ControlState,
  elementExpression: string,
  files: readonly string[],
  frameIndex?: number,
): Promise<boolean> {
  ctx.ensureOpen();
  ctx.assertMutationAllowed("DOM.setFileInputFiles");
  const frame = frameIndex === undefined ? undefined : frameByIndex(ctx, frameIndex);
  const sessionId = frame?.sessionId ?? ctx.sessionId;
  const frameId = frame?.frameId ?? ctx.mainFrameId ?? (await ctx.cdp.getMainFrameId(sessionId));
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
