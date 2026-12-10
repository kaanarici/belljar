import {
  type ActionEffect,
  type ActionEvidence,
  type ActionStep,
  type ActOptions,
  type BrowserControl,
  type CapturedApiExchange,
  expectationPathRegExp,
  type NetworkReceipt,
} from "@belljar/contracts";
import { ISOLATED_PRISTINE_DOM_HELPERS, type RawSnapshotResult } from "@belljar/engine/internal";
import type { CdpSessionBridge } from "../cdp-bridge.ts";
import type { ActionNetworkMark, NetworkCapture, NetworkIdleFilter } from "../network-capture.ts";
import { ACTIVE_ELEMENT_HELPER, type PreActionState } from "./target.ts";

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
  await control
    .evaluateIsolated(`(() => {
      try {
        if (globalThis.__belljarActionObs?.observer) {
          globalThis.__belljarActionObs.observer.disconnect();
        }
        globalThis.__belljarActionObs = null;
      } catch {}
    })()`)
    .catch(() => {});
}

export async function startGlobalPreObserver(control: BrowserControl): Promise<PreActionState> {
  return control.evaluateIsolated<PreActionState>(`(() => {
    ${ISOLATED_PRISTINE_DOM_HELPERS}
    ${ACTIVE_ELEMENT_HELPER}
    try {
      if (globalThis.__belljarActionObs?.observer) {
        globalThis.__belljarActionObs.observer.disconnect();
      }
    } catch {}
    const obsState = {
      observer: null,
      totalMutations: 0,
      windowMutations: 0,
      targetEl: null,
      targetRoot: document,
      targetDoc: document,
    };
    if (typeof MutationObserver !== "undefined") {
      const obs = new MutationObserver((records) => {
        const delta = records.length || 1;
        obsState.totalMutations += delta;
        obsState.windowMutations += delta;
      });
      try {
        const topRoot = __belljarP.docElement ? __belljarP.docElement.call(document) : document.documentElement;
        if (topRoot) obs.observe(topRoot, { childList: true, subtree: true, attributes: true, characterData: true });
      } catch {}
      obsState.observer = obs;
    }
    globalThis.__belljarActionObs = obsState;
    return {
      url: location.href,
      activeElementDesc: __belljarActiveDesc(),
      targetTag: "",
      targetType: "",
      targetRole: "",
      targetValue: "",
      targetChecked: false,
      targetEditable: false,
      targetIsCheckboxLike: false,
      targetIsPassword: false,
      domDigest: __belljarDomDigest(null),
    };
  })()`);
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

async function readPostNavigationState(
  control: BrowserControl,
  navTracker: CrossDocNavTracker,
  deadline: number,
): Promise<Omit<PostActionReadback, "settledMs">> {
  const remaining = Math.max(25, deadline - Date.now());
  if (!navTracker.loadFired) {
    await navTracker.waitForDocumentReady(Math.min(remaining, 2_500));
  }

  const probeExpr = `(() => {
    ${ISOLATED_PRISTINE_DOM_HELPERS}
    ${ACTIVE_ELEMENT_HELPER}
    return {
      readyState: document.readyState || "",
      url: location.href,
      title: document.title || "",
      activeElementDesc: __belljarActiveDesc(),
      domDigest: __belljarDomDigest(null),
    };
  })()`;

  const probeDeadline = Math.min(deadline, Date.now() + 500);
  while (Date.now() <= probeDeadline) {
    try {
      const state = await control.evaluateIsolated<{
        readyState: string;
        url: string;
        title: string;
        activeElementDesc: string;
        domDigest: string;
      }>(probeExpr);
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

  if (navTracker?.detected) {
    const readback = await readPostNavigationState(control, navTracker, deadline);
    await capture.flushPendingBodies(Math.min(100, Math.max(20, deadline - Date.now())));
    return {
      ...readback,
      settledMs: Math.round(performance.now() - t0),
    };
  }

  if (options.settleEnabled && capture.hasPendingSettleRequests(netFilter)) {
    const netWait = capture.waitForNetworkIdle(
      options.windowMs,
      Math.max(25, deadline - Date.now()),
      netFilter,
    );
    if (navTracker) {
      await Promise.race([netWait, navTracker.detectedPromise]);
      if (navTracker.detected) {
        const readback = await readPostNavigationState(control, navTracker, deadline);
        await capture.flushPendingBodies(Math.min(100, Math.max(20, deadline - Date.now())));
        return {
          ...readback,
          settledMs: Math.round(performance.now() - t0),
        };
      }
    } else {
      await netWait;
    }
  }

  const remaining = Math.max(10, deadline - Date.now());
  const windowMs = Math.max(10, options.windowMs);
  const effectiveMaxMs = options.settleEnabled ? Math.min(remaining, options.maxMs) : 0;

  // With no network activity since the action, one quiet window settles; otherwise keep two.
  const networkSilent =
    options.actionNetMark !== undefined &&
    capture.inFlightCount === 0 &&
    capture.lastNetworkActivityMs < options.actionNetMark.startedAtMs;
  let navigatedDuringEval = false;
  let readback: Omit<PostActionReadback, "settledMs">;
  try {
    const evalPromise = control.evaluateIsolated<Omit<PostActionReadback, "settledMs">>(`(async () => {
      ${ISOLATED_PRISTINE_DOM_HELPERS}
      ${ACTIVE_ELEMENT_HELPER}
      const settleEnabled = ${options.settleEnabled ? "true" : "false"};
      const windowMs = ${JSON.stringify(windowMs)};
      const maxMs = ${JSON.stringify(effectiveMaxMs)};
      const requiredQuietWindows = ${networkSilent ? 1 : 2};
      const obsState = globalThis.__belljarActionObs || null;

      if (settleEnabled && maxMs > 0 && typeof MutationObserver !== "undefined") {
        let localObs = null;
        let localWindowMutations = 0;
        let localTotalMutations = 0;
        const targetState = obsState || {
          totalMutations: 0,
          windowMutations: 0,
          targetEl: null,
          targetRoot: document,
          targetDoc: document,
        };

        if (!obsState) {
          localObs = new MutationObserver((records) => {
            const delta = records.length || 1;
            localTotalMutations += delta;
            localWindowMutations += delta;
          });
          try {
            const root = __belljarP.docElement ? __belljarP.docElement.call(document) : document.documentElement;
            if (root) localObs.observe(root, { childList: true, subtree: true, attributes: true, characterData: true });
          } catch {}
        }

        const startTs = Date.now();
        let quietWindows = 0;
        while (Date.now() - startTs < maxMs) {
          if (obsState) obsState.windowMutations = 0;
          else localWindowMutations = 0;

          const sleepTime = Math.min(windowMs, Math.max(5, maxMs - (Date.now() - startTs)));
          await new Promise((r) => setTimeout(r, sleepTime));

          const totalNodes = Math.max(1, document.querySelectorAll ? document.querySelectorAll("*").length : 1);
          const windowMut = obsState ? obsState.windowMutations : localWindowMutations;
          const rate = windowMut / totalNodes;
          if (rate <= 0.01) {
            quietWindows += 1;
            if (quietWindows >= requiredQuietWindows) break;
          } else {
            quietWindows = 0;
          }
        }

        if (localObs) {
          localObs.disconnect();
          targetState.totalMutations += localTotalMutations;
        }
      }

      let totalMutations = 0;
      let targetConnected = false;
      let targetValue;
      let targetChecked;
      let extraRoot = null;

      if (obsState) {
        totalMutations = obsState.totalMutations || 0;
        try { if (obsState.observer) obsState.observer.disconnect(); } catch {}
        let el = obsState.targetEl;
        if (el && !__pConnected(el) && obsState.target) {
          const postResolved = __belljarResolvePinned(obsState.target, obsState.expectedSnapshotId ?? null);
          if (postResolved.ok && postResolved.entry?.el) {
            el = postResolved.entry.el;
          }
        }
        if (el) {
          targetConnected = __pConnected(el);
          if (targetConnected) {
            const tag = __pTag(el).toLowerCase();
            if (tag === "input" || tag === "textarea" || tag === "select") {
              targetValue = __pVal(el);
            }
            const role = __pInferRole(el);
            if (role === "checkbox" || role === "radio" || role === "switch") {
              targetChecked = __pChecked(el);
            }
          }
        }
        extraRoot = obsState.targetRoot && obsState.targetRoot !== document ? obsState.targetRoot : obsState.targetDoc;
        globalThis.__belljarActionObs = null;
      }

      const readback = {
        url: location.href,
        title: document.title || "",
        activeElementDesc: __belljarActiveDesc(),
        targetConnected,
        ...(targetValue !== undefined ? { targetValue } : {}),
        ...(targetChecked !== undefined ? { targetChecked } : {}),
        totalMutations,
        domDigest: __belljarDomDigest(extraRoot && extraRoot !== document ? extraRoot : null),
        observerPresent: Boolean(obsState),
      };
      ${
        options.snapshotExpression
          ? `const snapStart = performance.now();
      const snapRaw = ${options.snapshotExpression};
      readback.snapshot = { raw: snapRaw, ms: performance.now() - snapStart };`
          : ""
      }
      return readback;
    })()`);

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

export function buildEvidenceAndEffect(params: {
  op: ActionStep["op"];
  pre: PreActionState;
  post: PostActionReadback;
  expectedValue?: string;
  typedText?: string;
  networkActivity: boolean;
  downloadTriggered: boolean;
  scrollChanged?: boolean;
}): { effect: ActionEffect; evidence: ActionEvidence } {
  const { op, pre, post, expectedValue, typedText, networkActivity, downloadTriggered, scrollChanged } =
    params;
  const urlChanged = Boolean(post.url && pre.url && post.url !== pre.url);
  const domMutated =
    post.totalMutations > 0 ||
    (Boolean(post.domDigest) && Boolean(pre.domDigest) && post.domDigest !== pre.domDigest) ||
    (!post.observerPresent && (urlChanged || networkActivity));
  const focusChanged = Boolean(post.activeElementDesc && post.activeElementDesc !== pre.activeElementDesc);
  const checkedFlipped =
    pre.targetIsCheckboxLike && post.targetChecked !== undefined && post.targetChecked !== pre.targetChecked;

  const rawAfterVal = post.targetValue;
  const valueChanged = rawAfterVal !== undefined && rawAfterVal !== pre.targetValue;
  const safeValueReadback =
    rawAfterVal !== undefined ? (pre.targetIsPassword ? "[REDACTED]" : rawAfterVal) : undefined;

  const evidence: ActionEvidence = {
    ...(safeValueReadback !== undefined ? { valueReadback: safeValueReadback } : {}),
    ...(pre.targetIsCheckboxLike ? { checkedFlipped } : {}),
    urlChanged,
    domMutated,
    focusChanged,
  };

  if (op === "fill") {
    if (rawAfterVal !== undefined && expectedValue !== undefined && rawAfterVal === expectedValue) {
      return { effect: "confirmed", evidence };
    }
    if (valueChanged) {
      return { effect: "partial", evidence: { ...evidence, reason: "value_transformed" } };
    }
    if (rawAfterVal === undefined && (domMutated || urlChanged)) {
      return { effect: "confirmed", evidence };
    }
    return { effect: "suspected_noop", evidence: { ...evidence, reason: "value_unchanged" } };
  }

  if (op === "type") {
    if (
      rawAfterVal !== undefined &&
      typedText !== undefined &&
      (typedText.length === 0 || (valueChanged && rawAfterVal.endsWith(typedText)))
    ) {
      return { effect: "confirmed", evidence };
    }
    if (valueChanged) {
      return { effect: "partial", evidence: { ...evidence, reason: "value_transformed" } };
    }
    if (domMutated || urlChanged) {
      return { effect: "confirmed", evidence };
    }
    return { effect: "suspected_noop", evidence: { ...evidence, reason: "value_unchanged" } };
  }

  if (op === "select") {
    if (rawAfterVal !== undefined && expectedValue !== undefined && rawAfterVal === expectedValue) {
      return { effect: "confirmed", evidence };
    }
    if (valueChanged) {
      return { effect: "partial", evidence: { ...evidence, reason: "selection_partial" } };
    }
    if (domMutated || urlChanged) {
      return { effect: "confirmed", evidence };
    }
    return { effect: "suspected_noop", evidence: { ...evidence, reason: "selection_unchanged" } };
  }

  if (op === "click") {
    if (checkedFlipped || urlChanged || domMutated || valueChanged || networkActivity || downloadTriggered) {
      return { effect: "confirmed", evidence };
    }
    if (focusChanged && pre.targetEditable) {
      return { effect: "confirmed", evidence };
    }
    return {
      effect: "suspected_noop",
      evidence: { ...evidence, reason: "no_observable_state_change" },
    };
  }

  if (op === "press") {
    if (checkedFlipped || urlChanged || domMutated || valueChanged || networkActivity || downloadTriggered) {
      return { effect: "confirmed", evidence };
    }
    if (focusChanged) {
      return { effect: "confirmed", evidence };
    }
    return {
      effect: "suspected_noop",
      evidence: { ...evidence, reason: "no_observable_state_change" },
    };
  }

  if (op === "hover") {
    // A hover over plain content legitimately changes nothing, so silence is not a failure signal.
    return urlChanged || domMutated || networkActivity
      ? { effect: "confirmed", evidence }
      : { effect: "unverifiable", evidence };
  }

  if (op === "upload") {
    if (valueChanged || domMutated || networkActivity) return { effect: "confirmed", evidence };
    return { effect: "suspected_noop", evidence: { ...evidence, reason: "file_input_unchanged" } };
  }

  if (op === "scroll") {
    if (scrollChanged || domMutated || networkActivity) {
      return { effect: "confirmed", evidence };
    }
    return {
      effect: "suspected_noop",
      evidence: { ...evidence, reason: "scroll_position_unchanged" },
    };
  }

  if (op === "eval") {
    if (urlChanged || domMutated || networkActivity) {
      return { effect: "confirmed", evidence };
    }
    return { effect: "unverifiable", evidence };
  }

  return { effect: "confirmed", evidence };
}

type Expectation = NonNullable<ActOptions["expect"]>;
type RequestExpectation = NonNullable<Expectation["request"]>;
type ObservedStatus = NonNullable<ActionEvidence["requestMatched"]>;

export interface ObservedRequest {
  method: string;
  url: string;
  origin: string;
  resourceType: string;
  status?: number;
}

export type ExpectationVerdict =
  | { kind: "matched"; requestMatched?: ObservedStatus }
  | { kind: "server_rejected"; serverRejected: ObservedStatus }
  | { kind: "unmet"; closest?: ObservedRequest };

const THIRD_PARTY_TELEMETRY_PATH_RE =
  /(?:^|[/._-])(?:analytics|telemetry|beacon|collect|pixel|track(?:ing)?|metrics|log|events?|gtag)(?:[/._?-]|$)/i;

function pathOf(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return url;
  }
}

function isApiRequest(r: ObservedRequest): boolean {
  return r.resourceType === "xhr" || r.resourceType === "fetch";
}

function toObservedStatus(r: ObservedRequest & { status: number }): ObservedStatus {
  return { method: r.method, url: r.url, status: r.status };
}

/** Merge CDP/broker receipts with captured API exchanges started after the action mark. */
export function collectObservedRequests(
  receipts: readonly NetworkReceipt[],
  exchanges: readonly CapturedApiExchange[],
): ObservedRequest[] {
  const byId = new Map<string, ObservedRequest>();
  for (const r of receipts) {
    byId.set(r.requestId, {
      method: r.method.toUpperCase(),
      url: r.url,
      origin: r.origin.toLowerCase(),
      resourceType: r.resourceType,
      ...(r.status !== undefined ? { status: r.status } : {}),
    });
  }
  for (const ex of exchanges) {
    const known = byId.get(ex.requestId);
    const status = ex.status > 0 ? ex.status : known?.status;
    byId.set(ex.requestId, {
      method: ex.method.toUpperCase(),
      url: ex.url,
      origin: ex.origin.toLowerCase(),
      resourceType: known?.resourceType ?? "fetch",
      ...(status !== undefined ? { status } : {}),
    });
  }
  return [...byId.values()];
}

/** Pings, beacons, and third-party pixels/analytics never prove that an action took effect. */
export function isTelemetryRequest(r: ObservedRequest, pageOrigin: string | undefined): boolean {
  if (r.resourceType === "ping" || r.resourceType === "beacon") return true;
  if (!pageOrigin || !r.origin || r.origin === pageOrigin.toLowerCase()) return false;
  return (
    r.resourceType === "image" ||
    r.resourceType === "other" ||
    THIRD_PARTY_TELEMETRY_PATH_RE.test(pathOf(r.url))
  );
}

/** First same-origin backing API call in the action window that the server rejected. */
export function findServerRejection(
  observed: readonly ObservedRequest[],
  pageOrigin: string | undefined,
): ObservedStatus | undefined {
  if (!pageOrigin) return undefined;
  const origin = pageOrigin.toLowerCase();
  for (const r of observed) {
    if (isApiRequest(r) && r.origin === origin && r.status !== undefined && r.status >= 400) {
      return toObservedStatus({ ...r, status: r.status });
    }
  }
  return undefined;
}

function statusMatches(expected: RequestExpectation["status"], status: number): boolean {
  if (expected === undefined) return status < 400;
  if (typeof expected === "number") return status === expected;
  return Math.floor(status / 100) === Number(expected[0]);
}

function originOf(raw: string): string {
  try {
    return new URL(raw).origin.toLowerCase();
  } catch {
    return raw.toLowerCase();
  }
}

/** Matcher for `path` (substring) or a `RegExp` / wire `pathPattern`; an invalid pattern never matches. */
function pathMatcher(req: RequestExpectation): (path: string) => boolean {
  if (typeof req.path === "string") {
    const needle = req.path;
    return (path) => path.includes(needle);
  }
  if (req.path === undefined && req.pathPattern === undefined) return () => true;
  const re = expectationPathRegExp(req);
  return (path) => re !== null && path.search(re) !== -1;
}

function shapeScore(
  req: RequestExpectation,
  pathOk: (path: string) => boolean,
  r: ObservedRequest,
): { score: number; full: boolean } {
  const methodOk = req.method === undefined || req.method.toUpperCase() === r.method;
  const originOk = req.origin === undefined || originOf(req.origin) === r.origin;
  const pathMatched = pathOk(pathOf(r.url));
  return {
    score: (pathMatched ? 4 : 0) + (methodOk ? 2 : 0) + (originOk ? 1 : 0) + (isApiRequest(r) ? 1 : 0),
    full: methodOk && originOk && pathMatched,
  };
}

export function describeExpectation(expect: Expectation): string {
  const parts: string[] = [];
  if (expect.request) {
    const { method, origin, path, pathPattern, pathFlags, status } = expect.request;
    const shownPath =
      path?.toString() ?? (pathPattern !== undefined ? `/${pathPattern}/${pathFlags ?? ""}` : "*");
    parts.push(`${method?.toUpperCase() ?? "*"} ${origin ?? ""}${shownPath} ${status ?? "<400"}`);
  }
  if (expect.urlContains !== undefined) parts.push(`url contains ${JSON.stringify(expect.urlContains)}`);
  if (expect.textContains !== undefined) parts.push(`text contains ${JSON.stringify(expect.textContains)}`);
  return parts.join(" & ");
}

export function evaluateExpectation(
  expect: Expectation,
  observed: readonly ObservedRequest[],
  page: { url: string; hasText: boolean },
): ExpectationVerdict {
  let requestMatched: ObservedStatus | undefined;
  if (expect.request) {
    const req = expect.request;
    const pathOk = pathMatcher(req);
    let closest: ObservedRequest | undefined;
    let closestScore = -1;
    let rejected: ObservedStatus | undefined;
    for (const r of observed) {
      const { score, full } = shapeScore(req, pathOk, r);
      if (score >= closestScore) {
        closest = r;
        closestScore = score;
      }
      if (!full || r.status === undefined) continue;
      if (statusMatches(req.status, r.status)) {
        requestMatched = toObservedStatus({ ...r, status: r.status });
        break;
      }
      if (r.status >= 400) rejected ??= toObservedStatus({ ...r, status: r.status });
    }
    if (!requestMatched) {
      if (rejected) return { kind: "server_rejected", serverRejected: rejected };
      return { kind: "unmet", ...(closest ? { closest } : {}) };
    }
  }
  if (expect.urlContains !== undefined && !page.url.includes(expect.urlContains)) return { kind: "unmet" };
  if (expect.textContains !== undefined && !page.hasText) return { kind: "unmet" };
  return { kind: "matched", ...(requestMatched ? { requestMatched } : {}) };
}

async function readExpectationPage(
  control: BrowserControl,
  textContains: string | undefined,
): Promise<{ url: string; hasText: boolean }> {
  const needle = textContains === undefined ? "null" : JSON.stringify(textContains);
  return control
    .evaluateIsolated<{ url: string; hasText: boolean }>(`(() => {
      const needle = ${needle};
      const text = document.body ? document.body.innerText || "" : "";
      return { url: location.href, hasText: needle === null || text.includes(needle) };
    })()`)
    .catch(() => ({ url: "", hasText: false }));
}

/** Poll until the expectation is matched or rejected, or `deadlineMs` passes. */
export async function awaitExpectation(
  control: BrowserControl,
  expect: Expectation,
  observe: () => ObservedRequest[],
  deadlineMs: number,
): Promise<ExpectationVerdict> {
  const needsPage = expect.urlContains !== undefined || expect.textContains !== undefined;
  for (;;) {
    const page = needsPage
      ? await readExpectationPage(control, expect.textContains)
      : { url: "", hasText: true };
    const verdict = evaluateExpectation(expect, observe(), page);
    if (verdict.kind !== "unmet" || Date.now() >= deadlineMs) return verdict;
    await new Promise((r) => setTimeout(r, 25));
  }
}
