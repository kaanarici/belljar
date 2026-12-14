import type { BrowserControl } from "@belljar/contracts";
import type { RawSnapshotResult } from "@belljar/engine/internal";
import type { CdpSessionBridge } from "../cdp-bridge.ts";
import type { ActionNetworkMark, NetworkCapture, NetworkIdleFilter } from "../network-capture.ts";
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
  domDigest: string;
  observerPresent: boolean;
  settledMs: number;
}

export interface CrossDocNavTracker {
  readonly detected: boolean;
  readonly domContentLoaded: boolean;
  readonly loadFired: boolean;
  readonly navigatedUrl: string;
  readonly detectedPromise: Promise<void>;
  waitForDocumentReady(timeoutMs: number): Promise<boolean>;
  dispose(): void;
}

export async function disconnectActionObserver(control: BrowserControl): Promise<void> {
  await callAction(control, "disconnectObserver").catch(() => {});
}

export async function startGlobalPreObserver(control: BrowserControl): Promise<PreActionState> {
  return callAction<PreActionState>(control, "preObserver");
}

export function createCrossDocNavTracker(bridge: CdpSessionBridge | null): CrossDocNavTracker {
  if (!bridge) {
    return {
      detected: false,
      domContentLoaded: false,
      loadFired: false,
      navigatedUrl: "",
      detectedPromise: new Promise<void>(() => {}),
      async waitForDocumentReady() {
        return false;
      },
      dispose() {},
    };
  }

  let detected = false;
  let domContentLoaded = false;
  let loadFired = false;
  let navigatedUrl = "";
  let resolveDetected: (() => void) | null = null;
  const detectedPromise = new Promise<void>((resolve) => {
    resolveDetected = resolve;
  });
  const dclWaiters: Array<() => void> = [];
  const loadWaiters: Array<() => void> = [];

  const markDetected = (url?: string) => {
    if (url) navigatedUrl = url;
    if (!detected) {
      detected = true;
      resolveDetected?.();
      resolveDetected = null;
    }
  };

  const markDcl = () => {
    markDetected();
    if (!domContentLoaded) {
      domContentLoaded = true;
      while (dclWaiters.length > 0) {
        dclWaiters.shift()?.();
      }
    }
  };

  const markLoaded = () => {
    markDcl();
    if (!loadFired) {
      loadFired = true;
      while (loadWaiters.length > 0) {
        loadWaiters.shift()?.();
      }
    }
  };

  const offFrameNav = bridge.on("Page.frameNavigated", (params) => {
    const frame = params.frame as { parentId?: string; url?: string } | undefined;
    if (frame && !frame.parentId) {
      markDetected(typeof frame.url === "string" ? frame.url : undefined);
    }
  });
  const offDcl = bridge.on("Page.domContentEventFired", () => {
    markDcl();
  });
  const offLoad = bridge.on("Page.loadEventFired", () => {
    markLoaded();
  });

  const waitForSignal = (
    alreadyDone: () => boolean,
    waiters: Array<() => void>,
    timeoutMs: number,
  ): Promise<boolean> => {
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
  };

  return {
    get detected() {
      return detected;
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
    detectedPromise,
    async waitForDocumentReady(timeoutMs: number): Promise<boolean> {
      if (loadFired) return true;
      if (!domContentLoaded) {
        await waitForSignal(() => domContentLoaded, dclWaiters, timeoutMs);
      }
      if (loadFired) return true;
      // After DOMContentLoaded, allow a brief bounded grace window for fast loads so slow
      // analytics pixels or images never stall cross-document click settlement for 4,000ms.
      await waitForSignal(() => loadFired, loadWaiters, Math.min(120, Math.max(10, timeoutMs)));
      return domContentLoaded || loadFired;
    },
    dispose(): void {
      offFrameNav();
      offDcl();
      offLoad();
      while (dclWaiters.length > 0) {
        dclWaiters.shift()?.();
      }
      while (loadWaiters.length > 0) {
        loadWaiters.shift()?.();
      }
    },
  };
}

function isContextDestroyedError(error: unknown): boolean {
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
    const f = tag(a) === "IFRAME" && a.contentDocument ? a.contentDocument.activeElement : null;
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

async function readPostNavigationState(
  control: BrowserControl,
  navTracker: CrossDocNavTracker,
  deadline: number,
): Promise<Omit<PostActionReadback, "settledMs">> {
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
  };
}

export async function settleAndReadPostState(
  control: BrowserControl,
  capture: NetworkCapture,
  options: {
    settleEnabled: boolean;
    windowMs: number;
    maxMs: number;
    navTracker?: CrossDocNavTracker;
    actionNetMark?: ActionNetworkMark;
    /** Snapshot expression to walk in the settle eval (no navigation path) instead of a separate eval. */
    snapshotExpression?: string;
  },
): Promise<PostActionReadback> {
  const t0 = performance.now();
  const deadline = Date.now() + options.maxMs;
  const navTracker = options.navTracker;
  const netFilter: NetworkIdleFilter | undefined = options.actionNetMark
    ? {
        sinceSeq: options.actionNetMark.seq,
        ...(options.actionNetMark.origin ? { origin: options.actionNetMark.origin } : {}),
        ignoreStreaming: true,
      }
    : undefined;

  if (!navTracker?.detected && options.settleEnabled && capture.hasPendingSettleRequests(netFilter)) {
    const netWait = capture.waitForNetworkIdle(
      options.windowMs,
      Math.max(25, deadline - Date.now()),
      netFilter,
    );
    await (navTracker ? Promise.race([netWait, navTracker.detectedPromise]) : netWait);
  }
  if (navTracker?.detected) {
    const readback = await readPostNavigationState(control, navTracker, deadline);
    await capture.flushPendingBodies(Math.min(100, Math.max(20, deadline - Date.now())));
    return { ...readback, settledMs: Math.round(performance.now() - t0) };
  }

  const remaining = Math.max(10, deadline - Date.now());
  const windowMs = Math.max(10, options.windowMs);
  const effectiveMaxMs = options.settleEnabled ? Math.min(remaining, options.maxMs) : 0;

  // The page settles after one uninterrupted quiet window from its last significant mutation; with a
  // request still in flight it needs two. Requests that start later are caught by the re-check below.
  const settleArgs: SettleArgs = {
    settleEnabled: options.settleEnabled,
    windowMs,
    effectiveMaxMs,
    networkSilent: capture.inFlightCount === 0,
  };
  let navigatedDuringEval = false;
  let readback: Omit<PostActionReadback, "settledMs">;
  try {
    // A fused snapshot walk only exists as an expression, so it rides the one-shot settle eval.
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
        navigatedDuringEval = true;
        readback = await readPostNavigationState(control, navTracker, deadline);
      } else {
        readback = winner.value;
      }
    } else {
      readback = await evalPromise;
    }
  } catch (error) {
    if (navTracker && (navTracker.detected || isContextDestroyedError(error))) {
      navigatedDuringEval = true;
      readback = await readPostNavigationState(control, navTracker, deadline);
    } else {
      readback = {
        url: "",
        activeElementDesc: "",
        targetConnected: false,
        totalMutations: 0,
        domDigest: "",
        observerPresent: false,
      };
    }
  }

  if (
    !navigatedDuringEval &&
    !navTracker?.detected &&
    options.settleEnabled &&
    capture.hasPendingSettleRequests(netFilter)
  ) {
    // The page may change after this wait, so the eval's title/snapshot are no longer the settled state.
    delete readback.title;
    delete readback.snapshot;
    const left = Math.max(20, deadline - Date.now());
    const netWait = capture.waitForNetworkIdle(options.windowMs, left, netFilter);
    if (navTracker) {
      await Promise.race([netWait, navTracker.detectedPromise]);
      if (navTracker.detected) {
        readback = await readPostNavigationState(control, navTracker, deadline);
      }
    } else {
      await netWait;
    }
  }

  await capture.flushPendingBodies(Math.min(200, Math.max(30, deadline - Date.now())));
  return {
    ...readback,
    settledMs: Math.round(performance.now() - t0),
  };
}
