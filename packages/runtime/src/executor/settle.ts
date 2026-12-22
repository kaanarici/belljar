// SPDX-License-Identifier: Apache-2.0
import { ActionRefusalError, type ActionRefusalReason, type BrowserControl } from "@belljar/contracts";
import type { RawSnapshotResult } from "@belljar/engine/internal";
import type { CdpSessionBridge } from "../cdp-bridge.ts";
import { type SettleArgs, settledPageExpression } from "./action-dom.ts";
import { callAction } from "./action-lib.ts";
import type { PreActionState } from "./target.ts";

export interface PostActionReadback {
  url: string;
  /** Present only when read after the page settled, so callers can reuse it instead of re-probing. */
  title?: string;
  /** The settled page's snapshot, walked in the same eval when the caller asked for one. */
  snapshot?: { raw: RawSnapshotResult; ms: number };
  activeElementDesc: string;
  targetConnected: boolean;
  targetValue?: string;
  targetChecked?: boolean;
  totalMutations: number;
  causalMutations?: number;
  persistentDomChanged?: boolean;
  urlChangedInInputTurn?: boolean;
  invalidEventFired?: boolean;
  submitEventFired?: boolean;
  domDigest: string;
  observerPresent: boolean;
  settledMs: number;
}

/** What the page guard did with our mouse press, if anything. */
interface PressVerdict {
  pressWithheld?: { reason: ActionRefusalReason; detail: string; inTop: boolean };
  pressInterrupted?: { detail: string };
}

/** The whole press was kept from its target, which was gone. Only a listener on the window itself may have seen it. */
export class PressWithheldError extends ActionRefusalError {
  readonly inTop: boolean;
  constructor({ reason, detail, inTop }: NonNullable<PressVerdict["pressWithheld"]>) {
    super(reason, detail);
    this.inTop = inTop;
  }
}

/** The page received the press but not the click, because the row became another one in between. */
export class PressInterruptedError extends Error {}

function assertPressed({ pressWithheld, pressInterrupted }: PressVerdict): void {
  if (pressWithheld) throw new PressWithheldError(pressWithheld);
  if (pressInterrupted) throw new PressInterruptedError(pressInterrupted.detail);
}

export interface CrossDocNavTracker {
  readonly started: boolean;
  readonly detected: boolean;
  readonly sameDocNavigated: boolean;
  readonly domContentLoaded: boolean;
  readonly loadFired: boolean;
  readonly navigatedUrl: string;
  readonly documentStatus: number | undefined;
  readonly detectedPromise: Promise<void>;
  onUpdate(listener: () => void): () => void;
  waitForDocumentReady(timeoutMs: number): Promise<boolean>;
  reset(): void;
  dispose(): void;
}

export async function disconnectActionObserver(control: BrowserControl): Promise<void> {
  await callAction(control, "disconnectObserver").catch(() => {});
}

/** Ends an action's observation without reading the page. Throws like `readPostActionState`. */
export async function endObservation(control: BrowserControl): Promise<void> {
  // A page that navigated away took its observer along, so there is no verdict to read.
  const verdict = await callAction<PressVerdict>(control, "disconnectObserver").catch(
    (): PressVerdict => ({}),
  );
  assertPressed(verdict);
}

export async function startGlobalPreObserver(control: BrowserControl): Promise<PreActionState> {
  return callAction<PreActionState>(control, "preObserver");
}

function waitForTrackerSignal(
  alreadyDone: () => boolean,
  waiters: Array<() => void>,
  timeoutMs: number,
): Promise<boolean> {
  if (alreadyDone()) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(
      () => {
        const idx = waiters.indexOf(onDone);
        if (idx !== -1) waiters.splice(idx, 1);
        resolve(alreadyDone());
      },
      Math.max(10, timeoutMs),
    );
    const onDone = () => {
      clearTimeout(timer);
      resolve(true);
    };
    waiters.push(onDone);
  });
}

const NOOP_NAV_TRACKER: CrossDocNavTracker = {
  started: false,
  detected: false,
  sameDocNavigated: false,
  domContentLoaded: false,
  loadFired: false,
  navigatedUrl: "",
  documentStatus: undefined,
  detectedPromise: new Promise<void>(() => {}),
  onUpdate: () => () => {},
  async waitForDocumentReady() {
    return false;
  },
  reset() {},
  dispose() {},
};

function isForeignMainFrame(
  getMainFrameId: (() => string | undefined) | undefined,
  params: Record<string, unknown>,
): boolean {
  const mainId = getMainFrameId?.();
  const frameId = typeof params.frameId === "string" ? params.frameId : undefined;
  return Boolean(mainId && frameId && frameId !== mainId);
}

export function createCrossDocNavTracker(
  bridge: CdpSessionBridge | null,
  getMainFrameId?: () => string | undefined,
): CrossDocNavTracker {
  if (!bridge) return NOOP_NAV_TRACKER;

  let started = false;
  let detected = false;
  let sameDocNavigated = false;
  let domContentLoaded = false;
  let loadFired = false;
  let navigatedUrl = "";
  let documentStatus: number | undefined;
  let resolveDetected: (() => void) | null = null;
  let detectedPromise = new Promise<void>((resolve) => {
    resolveDetected = resolve;
  });
  const dclWaiters: Array<() => void> = [];
  const loadWaiters: Array<() => void> = [];
  const updateListeners = new Set<() => void>();

  const notify = () => {
    for (const fn of [...updateListeners]) fn();
  };
  const markStarted = (url?: string) => {
    started = true;
    if (url) navigatedUrl = url;
    notify();
  };
  const markDetected = (url?: string) => {
    started = true;
    if (url) navigatedUrl = url;
    if (!detected) {
      detected = true;
      resolveDetected?.();
      resolveDetected = null;
    }
    notify();
  };
  const markDcl = () => {
    markDetected();
    if (!domContentLoaded) {
      domContentLoaded = true;
      while (dclWaiters.length > 0) dclWaiters.shift()?.();
      notify();
    }
  };
  const markLoaded = () => {
    markDcl();
    if (!loadFired) {
      loadFired = true;
      while (loadWaiters.length > 0) loadWaiters.shift()?.();
      notify();
    }
  };

  const offs = [
    bridge.on("Page.frameRequestedNavigation", (params) => {
      if (!isForeignMainFrame(getMainFrameId, params)) {
        markStarted(typeof params.url === "string" ? params.url : undefined);
      }
    }),
    bridge.on("Page.frameStartedLoading", (params) => {
      if (!isForeignMainFrame(getMainFrameId, params)) markStarted();
    }),
    bridge.on("Page.frameNavigated", (params) => {
      const frame = params.frame as { parentId?: string; url?: string } | undefined;
      if (frame && !frame.parentId) markDetected(typeof frame.url === "string" ? frame.url : undefined);
    }),
    bridge.on("Page.navigatedWithinDocument", (params) => {
      if (isForeignMainFrame(getMainFrameId, params)) return;
      sameDocNavigated = true;
      if (typeof params.url === "string") navigatedUrl = params.url;
      notify();
    }),
    bridge.on("Page.domContentEventFired", markDcl),
    bridge.on("Page.loadEventFired", markLoaded),
    bridge.on("Network.responseReceived", (params) => {
      const response = params.response as { status?: number } | undefined;
      if (String(params.type ?? "").toLowerCase() === "document" && typeof response?.status === "number") {
        documentStatus = response.status;
        notify();
      }
    }),
  ];

  return {
    get started() {
      return started;
    },
    get detected() {
      return detected;
    },
    get sameDocNavigated() {
      return sameDocNavigated;
    },
    get domContentLoaded() {
      return domContentLoaded;
    },
    get loadFired() {
      return loadFired;
    },
    get navigatedUrl() {
      return navigatedUrl;
    },
    get documentStatus() {
      return documentStatus;
    },
    get detectedPromise() {
      return detectedPromise;
    },
    onUpdate(listener: () => void): () => void {
      updateListeners.add(listener);
      return () => updateListeners.delete(listener);
    },
    async waitForDocumentReady(timeoutMs: number): Promise<boolean> {
      if (loadFired) return true;
      if (!domContentLoaded) await waitForTrackerSignal(() => domContentLoaded, dclWaiters, timeoutMs);
      if (loadFired) return true;
      await waitForTrackerSignal(() => loadFired, loadWaiters, Math.min(120, Math.max(10, timeoutMs)));
      return domContentLoaded || loadFired;
    },
    reset(): void {
      started = detected = sameDocNavigated = domContentLoaded = loadFired = false;
      navigatedUrl = "";
      documentStatus = undefined;
      detectedPromise = new Promise<void>((resolve) => {
        resolveDetected = resolve;
      });
    },
    dispose(): void {
      for (const off of offs) off();
      updateListeners.clear();
      while (dclWaiters.length > 0) dclWaiters.shift()?.();
      while (loadWaiters.length > 0) loadWaiters.shift()?.();
    },
  };
}

export function isContextDestroyedError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
  return (
    msg.includes("execution context was destroyed") ||
    msg.includes("cannot find context with specified id") ||
    msg.includes("inspected target navigated") ||
    msg.includes("context with specified id")
  );
}

/**
 * `POST_NAV_OP`'s result read with plain DOM calls, so a fresh document gets neither the `"dom"` nor the
 * `"action"` module installed. The ref suffix comes from `"dom"` only when it is already there.
 */
export const POST_NAV_EXPRESSION = `(() => {
  const d = document;
  const t = (d.body && d.body.textContent) || "";
  const R = globalThis[Symbol.for("belljar.isolated.dom")]?.__belljarP?.refSymbol;
  const tag = (e) => String(e.tagName || "").toUpperCase();
  let a = d.activeElement;
  for (let n = 0; a && n < 10; n++) {
    const s = a.shadowRoot && a.shadowRoot.activeElement;
    if (s && s !== a) { a = s; continue; }
    const f = (tag(a) === "IFRAME" || tag(a) === "FRAME") && a.contentDocument ? a.contentDocument.activeElement : null;
    if (f && f !== a) { a = f; continue; }
    break;
  }
  return {
    readyState: d.readyState || "",
    url: location.href,
    title: d.title || "",
    activeElementDesc: a ? tag(a) + "#" + (a.id || "") + "@" + (a.getAttribute("name") || "") + ":" + ((R && a[R]?.ref) || "") : "",
    domDigest: d.querySelectorAll("*").length + ":" + t.length + ":" + t.slice(0, 120) + ":" + t.slice(-120),
  };
})()`.replace(/\n\s*/g, "");

export async function readPostNavigationState(
  control: BrowserControl,
  navTracker: CrossDocNavTracker,
  deadline: number,
  t0 = performance.now(),
): Promise<PostActionReadback> {
  const remaining = Math.max(25, deadline - Date.now());
  if (!navTracker.loadFired) {
    await navTracker.waitForDocumentReady(Math.min(remaining, 2_500));
  }

  const probeDeadline = Math.min(deadline, Date.now() + 500);
  while (Date.now() <= probeDeadline) {
    try {
      const state = await control.evaluateIsolated<{
        readyState: string;
        url: string;
        title: string;
        activeElementDesc: string;
        domDigest: string;
      }>(POST_NAV_EXPRESSION);
      if (
        state.readyState === "complete" ||
        state.readyState === "interactive" ||
        navTracker.domContentLoaded ||
        navTracker.loadFired ||
        Date.now() + 25 >= probeDeadline
      ) {
        return {
          url: state.url || navTracker.navigatedUrl,
          ...(state.url ? { title: state.title } : {}),
          activeElementDesc: state.activeElementDesc,
          targetConnected: false,
          totalMutations: 0,
          domDigest: state.domDigest,
          observerPresent: false,
          settledMs: Math.round(performance.now() - t0),
        };
      }
      await new Promise((r) => setTimeout(r, 15));
    } catch (error) {
      if (isContextDestroyedError(error) && Date.now() < probeDeadline) {
        await new Promise((r) => setTimeout(r, 15));
        continue;
      }
      break;
    }
  }

  return {
    url: navTracker.navigatedUrl,
    activeElementDesc: "",
    targetConnected: false,
    totalMutations: 0,
    domDigest: "",
    observerPresent: false,
    settledMs: Math.round(performance.now() - t0),
  };
}

/** Immediate post-action state readback. Throws when the page guard kept the press, or its click, from the page. */
export async function readPostActionState(
  ...args: Parameters<typeof readPageState>
): Promise<PostActionReadback> {
  const post = await readPageState(...args);
  assertPressed(post);
  return post;
}

/** Zero fixed quiet timers; optionally walks a fused snapshot. */
async function readPageState(
  control: BrowserControl,
  options: {
    disconnect?: boolean;
    disconnectIfDirectChange?: SettleArgs["disconnectIfDirectChange"];
    navTracker?: CrossDocNavTracker;
    deadline?: number;
    snapshotExpression?: string;
    t0?: number;
  } = {},
): Promise<PostActionReadback & PressVerdict> {
  const t0 = options.t0 ?? performance.now();
  const navTracker = options.navTracker;
  const deadline = options.deadline ?? Date.now() + 2_000;
  if (navTracker?.detected) {
    return readPostNavigationState(control, navTracker, deadline, t0);
  }
  const settleArgs: SettleArgs = {
    disconnect: options.disconnect ?? true,
    ...(options.disconnectIfDirectChange
      ? { disconnectIfDirectChange: options.disconnectIfDirectChange }
      : {}),
  };
  try {
    const evalPromise = options.snapshotExpression
      ? control.evaluateIsolated<Omit<PostActionReadback, "settledMs">>(
          settledPageExpression(settleArgs, options.snapshotExpression),
        )
      : callAction<Omit<PostActionReadback, "settledMs">>(control, "settle", settleArgs);
    if (navTracker) {
      const winner = await Promise.race([
        evalPromise.then((value) => ({ kind: "eval" as const, value })),
        navTracker.detectedPromise.then(() => ({ kind: "nav" as const })),
      ]);
      if (winner.kind === "nav") {
        evalPromise.catch(() => {});
        return readPostNavigationState(control, navTracker, deadline, t0);
      }
      return { ...winner.value, settledMs: Math.round(performance.now() - t0) };
    }
    const readback = await evalPromise;
    return { ...readback, settledMs: Math.round(performance.now() - t0) };
  } catch (error) {
    if (navTracker && (navTracker.detected || isContextDestroyedError(error))) {
      return readPostNavigationState(control, navTracker, deadline, t0);
    }
    return {
      url: "",
      activeElementDesc: "",
      targetConnected: false,
      totalMutations: 0,
      domDigest: "",
      observerPresent: false,
      settledMs: Math.round(performance.now() - t0),
    };
  }
}

export function waitForPagePredicate(
  control: BrowserControl,
  args: { urlContains?: string; textContains?: string; timeoutMs: number },
): Promise<{ matched: boolean; url: string }> {
  return callAction<{ matched: boolean; url: string }>(control, "waitPredicate", args);
}
