import { randomUUID } from "node:crypto";
import {
  type ActionEffect,
  type ActionEvidence,
  type ActionStep,
  ActionUnknownAfterDispatchError,
  type ActOptions,
  type ActReceipt,
  type BatchActionReceipt,
  type BatchRunOptions,
  type BrowserControl,
  ControlAuthError,
  type HandoffDetection,
  LeaseExpiredError,
  type SecretResolver,
  SecretVaultError,
  type StepReceipt,
  type TerminalOutcome,
} from "@belljar/contracts";
import { CdpConnectionClosedError } from "@belljar/engine";
import { ISOLATED_PRISTINE_DOM_HELPERS } from "@belljar/engine/internal";
import type { CdpSessionBridge } from "../cdp-bridge.ts";
import { detectHandoff } from "../handoff.ts";
import type { ActionNetworkMark, NetworkCapture } from "../network-capture.ts";
import { parseFrameRef } from "../snapshot.ts";
import { resolveHumanizeConfig } from "./humanize.ts";
import {
  buildActIdempotencyRefusalReceipt,
  buildBatchIdempotencyRefusalReceipt,
  computeActionPayloadHash,
  resolveIdempotencyLedger,
  runIdempotent,
} from "./idempotency.ts";
import {
  confineUploadPaths,
  executeClick,
  executeEval,
  executeExtract,
  executeFill,
  executeHistory,
  executeHover,
  executePointClick,
  executePress,
  executeScroll,
  executeSelect,
  executeType,
  executeUpload,
  executeWaitFor,
  refScopeFor,
  runReadOnlyProbe,
} from "./ops.ts";
import {
  awaitExpectation,
  buildEvidenceAndEffect,
  collectObservedRequests,
  createCrossDocNavTracker,
  describeExpectation,
  disconnectActionObserver,
  findServerRejection,
  isTelemetryRequest,
  settleAndReadPostState,
  startGlobalPreObserver,
} from "./settle.ts";
import {
  ActionRefusalError,
  assertHumanDidNotInterfere,
  type ExecutorContext,
  frameScopedControl,
  getStepSnapshotId,
  getStepTarget,
  isFrameScoped,
  isPointTarget,
  isQueryTarget,
  normalizeTarget,
  type PreActionState,
  resolveQueryTarget,
} from "./target.ts";

type Op = ActionStep["op"];
/** Ops that act on the page (all refused to observers and read-only controls, all yield to a human). */
const PAGE_MUTATING_OPS: readonly Op[] = [
  "goto",
  "click",
  "hover",
  "back",
  "forward",
  "upload",
  "fill",
  "type",
  "press",
  "select",
  "scroll",
];
const SUPPORTED_OPS = new Set<string>([...PAGE_MUTATING_OPS, "waitFor", "extract", "eval"]);
/** Ops whose effect is judged from the settled DOM and network rather than reported directly. */
const MUTATING_OPS = new Set<Op>(["click", "hover", "upload", "fill", "type", "press", "select", "scroll"]);
const HUMAN_YIELD_OPS = new Set<Op>(PAGE_MUTATING_OPS);
const OBSERVER_FORBIDDEN_OPS = new Set<Op>([...PAGE_MUTATING_OPS, "eval"]);
const NON_IDEMPOTENT_OPS = new Set<Op>([
  "goto",
  "click",
  "back",
  "forward",
  "upload",
  "fill",
  "type",
  "press",
  "select",
]);

/** Where a step's target resolves: a selector or ref, possibly inside a cross-origin frame, or a point. */
interface StepTargeting {
  /** Control whose isolated evals reach the target's document. */
  readonly control: BrowserControl;
  readonly target?: string;
  readonly point?: { x: number; y: number };
  readonly snapshotId?: number;
}

async function resolveStepTargeting(
  control: BrowserControl,
  step: ActionStep,
  ctx: ExecutorContext,
  pinnedSnapshotId: number | undefined,
): Promise<StepTargeting> {
  const raw = "target" in step ? step.target : undefined;
  if (raw === undefined)
    return { control, ...(pinnedSnapshotId !== undefined ? { snapshotId: pinnedSnapshotId } : {}) };
  if (isPointTarget(raw)) return { control, point: { x: raw.x, y: raw.y } };
  let target = normalizeTarget(raw);
  let snapshotId = pinnedSnapshotId;
  if (target === undefined && isQueryTarget(raw)) {
    const resolved = resolveQueryTarget(raw, ctx.getLatestSnapshot?.());
    target = resolved.ref;
    snapshotId ??= resolved.snapshotId;
  }
  if (target === undefined) return { control };
  const frameRef = parseFrameRef(target);
  if (!frameRef) return { control, target, ...(snapshotId !== undefined ? { snapshotId } : {}) };
  return {
    control: await frameScopedControl(control, frameRef.frameIndex),
    target: frameRef.ref,
    ...(snapshotId !== undefined ? { snapshotId } : {}),
  };
}

export function isTransportBreakError(error: unknown, bridge: CdpSessionBridge | null): boolean {
  if (bridge?.isClosed) return true;
  if (error instanceof CdpConnectionClosedError) return true;
  if (error instanceof LeaseExpiredError) return true;
  if (error instanceof ActionUnknownAfterDispatchError) return true;
  if (
    error instanceof ControlAuthError &&
    (error.reason === "token_revoked" || error.reason === "token_expired")
  ) {
    return true;
  }
  return false;
}

/**
 * Plaintext for a `secret` fill/type step, resolved for the page's current origin and the session's
 * principal before the DOM is touched. Any vault refusal becomes a clean `secret_origin_refused` refusal.
 */
async function resolveSecretText(
  control: BrowserControl,
  bridge: CdpSessionBridge | null,
  ctx: ExecutorContext,
  secret: string,
): Promise<string> {
  const vault = ctx.secretVault;
  if (!vault) throw new ActionRefusalError("secret_origin_refused", `no secret vault for ${secret}`);
  // Inside a cross-origin frame the secret goes to the frame's origin, never the top page's.
  const url = isFrameScoped(control)
    ? await control.evaluateIsolated<string>("location.href")
    : (await runReadOnlyProbe<{ url: string }>(control, bridge, { kind: "page_location" })).url;
  try {
    return vault.resolveForOrigin(secret, url, ctx.principalId);
  } catch (error) {
    if (error instanceof SecretVaultError)
      throw new ActionRefusalError("secret_origin_refused", error.message);
    throw error;
  }
}

/**
 * A bridge for typing a secret key by key: before each key-down or text insert it re-checks that the page
 * is still on an origin the secret allows and that focus is still on the pinned target, so a focus move or
 * navigation mid-typing can never route the remaining characters elsewhere.
 */
function secretInputBridge(
  control: BrowserControl,
  bridge: CdpSessionBridge,
  ctx: ExecutorContext,
  secret: string,
  target: string,
  snapshotId: number | undefined,
): CdpSessionBridge {
  const focused = `(() => {
    ${ISOLATED_PRISTINE_DOM_HELPERS}
    const res = __belljarResolvePinned(${JSON.stringify(target)}, ${JSON.stringify(snapshotId ?? null)});
    if (!res.ok) return false;
    let active = document.activeElement;
    for (;;) {
      const inner = active?.shadowRoot?.activeElement ?? (active?.contentDocument?.activeElement || null);
      if (!inner || inner === active) break;
      active = inner;
    }
    return active === res.entry.el;
  })()`;
  const guarded: CdpSessionBridge = Object.create(bridge);
  guarded.send = async (method, params) => {
    const isKeyboardSend =
      (method === "Input.dispatchKeyEvent" && params?.type !== "keyUp") || method === "Input.insertText";
    if (isKeyboardSend) {
      await resolveSecretText(control, bridge, ctx, secret);
      if ((await control.evaluateIsolated<boolean>(focused)) !== true) {
        throw new ActionRefusalError("secret_origin_refused", `focus left the target while typing ${secret}`);
      }
    }
    return bridge.send(method, params);
  };
  return guarded;
}

/**
 * Top-level keyboard input lands in whichever document Chrome has focused when it arrives, so a hostile top
 * page can pull focus away from a cross-origin frame between focus and dispatch. Secrets for a frame are
 * therefore written only by the frame's isolated-world setter and never travel through top-level input.
 */
function secretInputBridgeFor(
  control: BrowserControl,
  bridge: CdpSessionBridge | null,
  secret: string | undefined,
): CdpSessionBridge | null {
  return secret !== undefined && isFrameScoped(control) ? null : bridge;
}

/** Maps every string in plain data (strings, arrays, plain objects), leaving the shape intact. */
export function mapStrings<T>(value: T, fn: (text: string) => string): T {
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") return fn(v);
    if (Array.isArray(v)) return v.map(walk);
    if (v !== null && typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype) {
      return Object.fromEntries(Object.entries(v).map(([k, item]) => [k, walk(item)]));
    }
    return v;
  };
  return walk(value) as T;
}

/** Deep-redacts every string in plain data (receipts, snapshots, exchanges) with the vault's redactor. */
export function redactSecrets<T>(value: T, vault: SecretResolver | undefined): T {
  return vault && vault.size > 0 ? mapStrings(value, (text) => vault.redact(text)) : value;
}

function buildActReceiptFromBatch(
  batch: BatchActionReceipt,
  step: ActionStep,
  options: ActOptions,
  idempotencyKey?: string,
): ActReceipt {
  const first = batch.steps[0];
  const target = getStepTarget(step);
  const snapshotId = getStepSnapshotId(step, options.snapshotId);
  return {
    actionId: batch.actionId,
    leaseId: batch.leaseId,
    generation: batch.generation,
    op: step.op,
    ...(target !== undefined ? { target } : {}),
    ...(snapshotId !== undefined ? { snapshotId } : {}),
    durationMs: first?.durationMs ?? batch.totalMs,
    ...(first?.settledMs !== undefined ? { settledMs: first.settledMs } : {}),
    ok: first?.ok ?? false,
    outcome: first?.outcome ?? batch.outcome,
    effect: first?.effect ?? "refused",
    evidence: first?.evidence ?? {},
    ...(first?.rerenderSurvived ? { rerenderSurvived: true } : {}),
    ...(idempotencyKey ? { idempotencyKey, idempotentReplay: false } : {}),
    url: batch.url ?? "",
    title: batch.title,
    ...(first?.value !== undefined ? { value: first.value } : {}),
    ...(first?.error ? { error: first.error } : {}),
    ...(batch.handoff ? { handoff: batch.handoff } : {}),
  };
}

export async function executeBatch(
  control: BrowserControl,
  bridge: CdpSessionBridge | null,
  capture: NetworkCapture,
  steps: readonly ActionStep[],
  options: BatchRunOptions = {},
  ctx: ExecutorContext = {},
): Promise<BatchActionReceipt> {
  const idempotencyKey = options.idempotencyKey?.trim() || undefined;
  if (idempotencyKey) {
    const ledger = resolveIdempotencyLedger(control, ctx);
    const payloadHash = computeActionPayloadHash({
      kind: "batch",
      steps,
      snapshotId: options.snapshotId ?? null,
      stopOnError: options.stopOnError ?? true,
    });
    const firstStep = steps[0];
    const firstTarget = firstStep ? getStepTarget(firstStep) : undefined;
    return runIdempotent({
      ledger,
      key: idempotencyKey,
      kind: "batch",
      payloadHash,
      buildRefusal: (reason, detail) =>
        buildBatchIdempotencyRefusalReceipt(control, firstStep, firstTarget, idempotencyKey, reason, detail),
      ...(options.throwOnRefusal
        ? {
            onLedgerFull: (detail: string): never => {
              throw new ActionRefusalError("idempotency_ledger_full", detail);
            },
          }
        : {}),
      run: () => executeBatchCore(control, bridge, capture, steps, options, ctx, idempotencyKey),
    });
  }

  return executeBatchCore(control, bridge, capture, steps, options, ctx);
}

export async function executeBatchCore(
  control: BrowserControl,
  bridge: CdpSessionBridge | null,
  capture: NetworkCapture,
  steps: readonly ActionStep[],
  options: BatchRunOptions = {},
  ctx: ExecutorContext = {},
  idempotencyKey?: string,
): Promise<BatchActionReceipt> {
  const actionId = randomUUID();
  const startedAtMs = Date.now();
  const batchStartPerf = performance.now();
  const settleEnabled = options.settle ?? true;
  const settleQuietMs = options.settleQuietMs ?? 50;
  const settleMaxMs = options.settleMaxMs ?? 2_000;
  const stopOnError = options.stopOnError ?? true;
  const humanize = resolveHumanizeConfig(ctx.humanize, options.humanize);

  await capture.ensureNetworkEnabled();

  const netStartIdx = control.networkReceipts().length;
  const apiStartIdx = capture.getExchangeCount();
  const stepReceipts: StepReceipt[] = [];
  const extracted: Record<string, unknown> = {};
  let hasExtracted = false;
  let outcome: TerminalOutcome = "ok";
  let lastHttpStatus: number | undefined;
  let failureDetail: string | undefined;
  // The last step's settled url/title, so the batch does not re-probe a page that already settled.
  let settledMeta: { url: string; title: string } | undefined;

  for (const [i, step] of steps.entries()) {
    settledMeta = undefined;
    if (options.signal?.aborted) {
      if (outcome === "ok") outcome = "action_failed";
      failureDetail = "action_aborted";
      break;
    }
    const stepStart = performance.now();
    const target = getStepTarget(step);
    const pinnedSnapshotId = getStepSnapshotId(step, options.snapshotId);
    const rawOp = step && typeof step === "object" ? (step as { op?: unknown }).op : undefined;

    if (typeof rawOp !== "string" || !SUPPORTED_OPS.has(rawOp)) {
      const msg =
        rawOp === undefined
          ? "Action step is missing required 'op' field"
          : `Unsupported action op: ${String(rawOp)}`;
      if (options.throwOnRefusal) {
        throw new ActionRefusalError("unsupported_op", msg);
      }
      if (outcome === "ok") outcome = "action_failed";
      failureDetail = msg;
      stepReceipts.push({
        index: i,
        op: (typeof rawOp === "string" ? rawOp : "unknown") as ActionStep["op"],
        ...(target !== undefined ? { target } : {}),
        durationMs: Math.max(1, Math.round(performance.now() - stepStart)),
        ok: false,
        outcome: "action_failed",
        effect: "refused",
        evidence: { reason: "unsupported_op" },
        error: msg,
      });
      if (stopOnError) break;
      continue;
    }

    if (control.role === "observer" && OBSERVER_FORBIDDEN_OPS.has(step.op)) {
      throw new ControlAuthError(
        "observer_mutation_forbidden",
        control.leaseId,
        `observer role cannot execute "${step.op}" step`,
      );
    }
    if (control.capability === "read" && OBSERVER_FORBIDDEN_OPS.has(step.op)) {
      throw new ControlAuthError(
        "capability_exceeded",
        control.leaseId,
        `read-only capability cannot execute "${step.op}" step`,
      );
    }

    const startHumanSeq = ctx.getHumanInteractionSeq?.() ?? 0;
    const stepApiStart = capture.getExchangeCount();
    const stepDlStart = capture.getDownloads().length;
    const stepNetMark = capture.markActionStart();
    let dispatched = false;
    const navTracker =
      step.op === "click" || step.op === "press" || step.op === "hover" || step.op === "upload"
        ? createCrossDocNavTracker(bridge)
        : null;
    // The control that reaches this step's target document; the top-level one for page-wide work.
    let ctl: BrowserControl = control;

    try {
      if (HUMAN_YIELD_OPS.has(step.op)) {
        assertHumanDidNotInterfere(ctx, startHumanSeq, options.expectedHumanInteractionSeq);
      }

      if (pinnedSnapshotId !== undefined && ctx.getLatestSnapshotId) {
        const latest = ctx.getLatestSnapshotId();
        if (latest !== pinnedSnapshotId) {
          throw new ActionRefusalError(
            "stale_snapshot",
            `Snapshot ${pinnedSnapshotId} is stale (current is ${latest})`,
          );
        }
      }

      let value: unknown;
      let preState: PreActionState | null = null;
      let rerenderSurvived = false;
      let expectedValue: string | undefined;
      let typedText: string | undefined;
      let scrollChanged: boolean | undefined;
      let directEffect: ActionEffect | undefined;
      let directEvidence: ActionEvidence | undefined;
      let secretName: string | undefined;
      const targeting = await resolveStepTargeting(control, step, ctx, pinnedSnapshotId);
      ctl = targeting.control;
      const stepSnapshotId = targeting.snapshotId;

      switch (step.op) {
        case "goto": {
          const beforeUrl = await runReadOnlyProbe<{ url: string; title: string }>(control, bridge, {
            kind: "page_location",
          })
            .then((m) => m.url)
            .catch(() => "");
          dispatched = true;
          const nav = await control.navigate(step.url, {
            ...(step.waitUntil ? { waitUntil: step.waitUntil } : {}),
            ...(step.timeoutMs !== undefined ? { timeoutMs: step.timeoutMs } : {}),
          });
          lastHttpStatus = nav.status;
          ctx.onNavigation?.();
          if (nav.receipt.outcome !== "ok") {
            outcome = nav.receipt.outcome;
            throw new Error(`goto ${step.url} failed: ${nav.receipt.outcome} (${nav.receipt.detail ?? ""})`);
          }
          value = { url: nav.finalUrl, status: nav.status, navMs: nav.navMs };
          directEffect = "confirmed";
          directEvidence = { urlChanged: nav.finalUrl !== beforeUrl };
          break;
        }
        case "click": {
          if (targeting.point) {
            dispatched = true;
            const res = await executePointClick(
              ctl,
              bridge,
              targeting.point,
              ctx,
              startHumanSeq,
              options.expectedHumanInteractionSeq,
              humanize,
            );
            preState = res.pre;
            break;
          }
          const resolvedTarget = targeting.target;
          if (!resolvedTarget) {
            throw new ActionRefusalError("target_not_found", "click step missing valid target");
          }
          dispatched = true;
          const res = await executeClick(
            ctl,
            bridge,
            resolvedTarget,
            step.timeoutMs ?? 3_000,
            stepSnapshotId,
            ctx,
            startHumanSeq,
            options.expectedHumanInteractionSeq,
            humanize,
          );
          preState = res.pre;
          rerenderSurvived = res.rerenderSurvived;
          break;
        }
        case "hover": {
          const hoverTarget = targeting.point ?? targeting.target;
          if (!hoverTarget)
            throw new ActionRefusalError("target_not_found", "hover step missing valid target");
          const res = await executeHover(
            ctl,
            bridge,
            hoverTarget,
            step.timeoutMs ?? 3_000,
            stepSnapshotId,
            ctx,
            startHumanSeq,
            options.expectedHumanInteractionSeq,
            humanize,
          );
          preState = res.pre;
          rerenderSurvived = res.rerenderSurvived;
          break;
        }
        case "back":
        case "forward": {
          dispatched = true;
          const res = await executeHistory(control, bridge, step.op, step.timeoutMs ?? 10_000);
          ctx.onNavigation?.();
          value = { url: res.url };
          directEffect = "confirmed";
          directEvidence = { urlChanged: res.url !== res.fromUrl };
          break;
        }
        case "upload": {
          const resolvedTarget = targeting.target;
          if (!resolvedTarget)
            throw new ActionRefusalError("target_not_found", "upload step missing valid target");
          const files = confineUploadPaths(step.files, ctx.uploadRoots);
          dispatched = true;
          const res = await executeUpload(
            ctl,
            resolvedTarget,
            files,
            step.timeoutMs ?? 3_000,
            stepSnapshotId,
            ctx,
            startHumanSeq,
            options.expectedHumanInteractionSeq,
            control,
          );
          preState = res.pre;
          break;
        }
        case "fill": {
          const resolvedTarget = targeting.target;
          if (!resolvedTarget) {
            throw new ActionRefusalError("target_not_found", "fill step missing valid target");
          }
          secretName = step.secret;
          const fillValue =
            step.secret === undefined ? step.value : await resolveSecretText(ctl, bridge, ctx, step.secret);
          dispatched = true;
          expectedValue = fillValue;
          const fillBridge =
            step.secret !== undefined && humanize?.keyboard && bridge && !isFrameScoped(ctl)
              ? secretInputBridge(ctl, bridge, ctx, step.secret, resolvedTarget, stepSnapshotId)
              : secretInputBridgeFor(ctl, bridge, step.secret);
          const res = await executeFill(
            ctl,
            fillBridge,
            resolvedTarget,
            fillValue,
            step.timeoutMs ?? 3_000,
            stepSnapshotId,
            ctx,
            startHumanSeq,
            options.expectedHumanInteractionSeq,
            humanize,
          );
          preState = res.pre;
          rerenderSurvived = res.rerenderSurvived;
          break;
        }
        case "type": {
          const resolvedTarget = targeting.target;
          if (!resolvedTarget) {
            throw new ActionRefusalError("target_not_found", "type step missing valid target");
          }
          secretName = step.secret;
          const text =
            step.secret === undefined ? step.text : await resolveSecretText(ctl, bridge, ctx, step.secret);
          dispatched = true;
          typedText = text;
          const res = await executeType(
            ctl,
            step.secret !== undefined && bridge && !isFrameScoped(ctl)
              ? secretInputBridge(ctl, bridge, ctx, step.secret, resolvedTarget, stepSnapshotId)
              : secretInputBridgeFor(ctl, bridge, step.secret),
            resolvedTarget,
            text,
            step.delayMs ?? 0,
            step.timeoutMs ?? 3_000,
            stepSnapshotId,
            ctx,
            startHumanSeq,
            options.expectedHumanInteractionSeq,
            humanize,
          );
          preState = res.pre;
          rerenderSurvived = res.rerenderSurvived;
          break;
        }
        case "press": {
          dispatched = true;
          const res = await executePress(
            ctl,
            bridge,
            step.key,
            targeting.target,
            step.timeoutMs ?? 3_000,
            stepSnapshotId,
            ctx,
            startHumanSeq,
            options.expectedHumanInteractionSeq,
            humanize,
          );
          preState = res.pre;
          rerenderSurvived = res.rerenderSurvived;
          break;
        }
        case "select": {
          const resolvedTarget = targeting.target;
          if (!resolvedTarget) {
            throw new ActionRefusalError("target_not_found", "select step missing valid target");
          }
          dispatched = true;
          const res = await executeSelect(
            ctl,
            resolvedTarget,
            step.value,
            step.timeoutMs ?? 3_000,
            stepSnapshotId,
            ctx,
            startHumanSeq,
            options.expectedHumanInteractionSeq,
          );
          value = res.selected;
          expectedValue = res.selected;
          preState = res.pre;
          rerenderSurvived = res.rerenderSurvived;
          break;
        }
        case "scroll": {
          const res = await executeScroll(
            ctl,
            targeting.target !== undefined ? { ...step, target: targeting.target } : step,
            stepSnapshotId,
            bridge,
            ctx,
            startHumanSeq,
            options.expectedHumanInteractionSeq,
            humanize,
          );
          value = {
            scrollTop: res.scrollTop,
            scrollHeight: res.scrollHeight,
            clientHeight: res.clientHeight,
          };
          scrollChanged = res.scrollChanged;
          preState = res.pre;
          rerenderSurvived = res.rerenderSurvived;
          break;
        }
        case "waitFor":
          value = await executeWaitFor(
            control,
            bridge,
            capture,
            step,
            refScopeFor(control, pinnedSnapshotId),
          );
          directEffect = "confirmed";
          directEvidence = {};
          break;
        case "extract":
          value = await executeExtract(control, bridge, step, refScopeFor(control, pinnedSnapshotId));
          hasExtracted = true;
          extracted[`step_${i}`] = value;
          directEffect = "confirmed";
          directEvidence = {};
          break;
        case "eval": {
          const preEval = await startGlobalPreObserver(control).catch(() => null);
          value = await executeEval(control, step.fn);
          if (preEval) {
            const postEval = await settleAndReadPostState(control, capture, {
              settleEnabled: false,
              windowMs: settleQuietMs,
              maxMs: 0,
            });
            const newReceipts = control
              .networkReceipts()
              .filter((r) => r.startedAtMs >= stepNetMark.startedAtMs);
            const hasMeaningfulNet =
              newReceipts.some(
                (r) =>
                  r.resourceType === "document" || r.resourceType === "xhr" || r.resourceType === "fetch",
              ) || capture.getExchangeCount() > stepApiStart;
            const evalRes = buildEvidenceAndEffect({
              op: "eval",
              pre: preEval,
              post: postEval,
              networkActivity: hasMeaningfulNet,
              downloadTriggered: capture.getDownloads().length > stepDlStart,
            });
            directEffect = evalRes.effect;
            directEvidence = evalRes.evidence;
          } else {
            directEffect = "unverifiable";
            directEvidence = {};
          }
          break;
        }
        default: {
          throw new ActionRefusalError(
            "unsupported_op",
            `Unsupported action op: ${String((step as { op?: unknown }).op)}`,
          );
        }
      }

      let settledMs: number | undefined;
      let effect: ActionEffect = directEffect ?? "unverifiable";
      let evidence: ActionEvidence = directEvidence ?? {};
      let expectFailure: string | undefined;

      if (MUTATING_OPS.has(step.op) && preState) {
        let preOrigin: string | undefined;
        try {
          if (preState.url) preOrigin = new URL(preState.url).origin;
        } catch {
          // ignore non-http URLs
        }
        const actionNetMark: ActionNetworkMark = {
          ...stepNetMark,
          ...(preOrigin ? { origin: preOrigin } : {}),
        };
        const expectDeadline = Date.now() + settleMaxMs;
        const expectation = "expect" in step ? step.expect : undefined;
        // `expect` keeps polling after settle, so only an expect-free last step can walk the snapshot early.
        // The fused walk is a top-document snapshot, so a step inside a frame settles without it.
        const fused =
          i === steps.length - 1 && !expectation && ctl === control ? ctx.fusedSnapshot : undefined;
        if (fused) fused.attempted = true;
        const post = await settleAndReadPostState(ctl, capture, {
          settleEnabled,
          windowMs: settleQuietMs,
          maxMs: settleMaxMs,
          actionNetMark,
          ...(navTracker ? { navTracker } : {}),
          ...(fused ? { snapshotExpression: fused.expression } : {}),
        });
        if (fused && post.snapshot) fused.result = post.snapshot;
        if (!expectation && post.title !== undefined) settledMeta = { url: post.url, title: post.title };
        if (settleEnabled) settledMs = post.settledMs;
        // An explicit `expect` matches every request in the action window (a cross-origin `/events`
        // write can be the point); only the no-expect heuristic below ignores telemetry.
        const observeAll = () =>
          collectObservedRequests(
            control.networkReceipts().filter((r) => r.startedAtMs >= stepNetMark.startedAtMs),
            capture.getApiExchanges(stepApiStart),
          );
        const observed = observeAll().filter((r) => !isTelemetryRequest(r, preOrigin));
        const networkActivity =
          observed.some(
            (r) => r.resourceType === "document" || r.resourceType === "xhr" || r.resourceType === "fetch",
          ) || capture.getInFlightApiRequests(stepNetMark.seq).length > 0;
        const downloadTriggered = capture.getDownloads().length > stepDlStart;

        const evaluated = buildEvidenceAndEffect({
          op: step.op,
          pre: preState,
          post,
          ...(expectedValue !== undefined ? { expectedValue } : {}),
          ...(typedText !== undefined ? { typedText } : {}),
          networkActivity,
          downloadTriggered,
          ...(scrollChanged !== undefined ? { scrollChanged } : {}),
        });
        effect = evaluated.effect;
        evidence = evaluated.evidence;
        if (expectation) {
          const verdict = await awaitExpectation(ctl, expectation, observeAll, expectDeadline);
          if (verdict.kind === "matched") {
            effect = "confirmed";
            evidence = {
              ...evidence,
              ...(verdict.requestMatched ? { requestMatched: verdict.requestMatched } : {}),
            };
            delete evidence.reason;
          } else {
            const expected = describeExpectation(expectation);
            const reason = verdict.kind === "server_rejected" ? "server_rejected" : "expect_unmet";
            const closest = verdict.kind === "unmet" ? verdict.closest : verdict.serverRejected;
            effect = "suspected_noop";
            evidence = {
              ...evidence,
              ...(verdict.kind === "server_rejected" ? { serverRejected: verdict.serverRejected } : {}),
              expectMiss: {
                expected,
                ...(closest
                  ? {
                      closestRequest: {
                        method: closest.method,
                        url: closest.url,
                        ...(closest.status !== undefined ? { status: closest.status } : {}),
                      },
                    }
                  : {}),
              },
              reason,
            };
            expectFailure =
              verdict.kind === "server_rejected"
                ? `${reason}: ${verdict.serverRejected.method} ${verdict.serverRejected.url} returned ${verdict.serverRejected.status} (expected ${expected})`
                : `${reason}: ${expected} not observed within ${settleMaxMs}ms`;
          }
        } else {
          const serverRejected = findServerRejection(observed, preOrigin);
          if (serverRejected) {
            evidence = { ...evidence, serverRejected };
            if (effect === "confirmed") {
              effect = "partial";
              evidence.reason = "server_rejected";
            }
          }
        }
        if (evidence.urlChanged) {
          ctx.onNavigation?.();
        }
      }

      if (secretName !== undefined && evidence.valueReadback !== undefined) {
        // The page may transform the value; never echo any readback of a secret field.
        evidence = { ...evidence, valueReadback: `[REDACTED:${secretName}]` };
      }

      stepReceipts.push({
        index: i,
        op: step.op,
        ...(target !== undefined ? { target } : {}),
        durationMs: Math.max(1, Math.round(performance.now() - stepStart)),
        ...(settledMs !== undefined ? { settledMs } : {}),
        ok: !expectFailure,
        outcome: expectFailure ? "action_failed" : "ok",
        effect,
        evidence,
        ...(rerenderSurvived ? { rerenderSurvived: true } : {}),
        ...(value !== undefined ? { value } : {}),
        ...(expectFailure ? { error: expectFailure } : {}),
      });
      if (expectFailure) {
        if (outcome === "ok") outcome = "action_failed";
        failureDetail = expectFailure;
        if (stopOnError) break;
      }
    } catch (error) {
      settledMeta = undefined;
      if (error instanceof ControlAuthError) {
        throw error;
      }
      await disconnectActionObserver(ctl);
      const msg = error instanceof Error ? error.message : String(error);

      if (error instanceof ActionRefusalError) {
        if (options.throwOnRefusal) {
          throw error;
        }
        if (outcome === "ok") outcome = "action_failed";
        failureDetail = msg;
        stepReceipts.push({
          index: i,
          op: step.op,
          ...(target !== undefined ? { target } : {}),
          durationMs: Math.max(1, Math.round(performance.now() - stepStart)),
          ok: false,
          outcome: "action_failed",
          effect: "refused",
          evidence: { reason: error.reason },
          error: msg,
        });
        if (stopOnError) break;
        continue;
      }

      const brokeAfterDispatch =
        dispatched && NON_IDEMPOTENT_OPS.has(step.op) && isTransportBreakError(error, bridge);
      const stepOutcome: TerminalOutcome = brokeAfterDispatch
        ? "action_unknown_after_dispatch"
        : outcome !== "ok"
          ? outcome
          : "action_failed";
      if (brokeAfterDispatch) {
        outcome = "action_unknown_after_dispatch";
      } else if (outcome === "ok") {
        outcome = "action_failed";
      }
      failureDetail = msg;
      stepReceipts.push({
        index: i,
        op: step.op,
        ...(target !== undefined ? { target } : {}),
        durationMs: Math.max(1, Math.round(performance.now() - stepStart)),
        ok: false,
        outcome: stepOutcome,
        effect: brokeAfterDispatch ? "unverifiable" : "refused",
        evidence: { reason: brokeAfterDispatch ? "transport_closed_after_dispatch" : msg },
        error: msg,
      });
      // Never auto-retry or continue after action_unknown_after_dispatch!
      if (brokeAfterDispatch || stopOnError) break;
    } finally {
      navTracker?.dispose();
    }
  }

  await capture.flushPendingBodies(300);

  if (settleEnabled && steps.some((s) => MUTATING_OPS.has(s.op))) {
    await capture.disableNetworkIfIdle();
  }

  const pageMeta =
    settledMeta ??
    (await runReadOnlyProbe<{ url: string; title: string }>(control, bridge, {
      kind: "page_location",
    }).catch(() => ({ url: "", title: "" })));

  const liveMainStatus = control.getLastMainDocumentStatus?.() ?? bridge?.getLastMainDocumentStatus?.();
  if (liveMainStatus !== undefined) {
    lastHttpStatus = liveMainStatus;
  }

  let handoff: HandoffDetection | undefined;
  if (options.checkHandoff) {
    handoff = await detectHandoff(control, lastHttpStatus, bridge);
    if (handoff.needed && handoff.outcome && outcome === "ok") {
      outcome = handoff.outcome;
    }
  }

  const totalMs = Math.max(1, Math.round(performance.now() - batchStartPerf));
  const allReceipts = control.networkReceipts();
  const batchNetworkReceipts = allReceipts.slice(netStartIdx);
  const batchApiExchanges = capture.getApiExchanges(apiStartIdx);

  const batchEffect: ActionEffect | undefined =
    stepReceipts.length > 0 ? stepReceipts[stepReceipts.length - 1]?.effect : undefined;
  const batchEvidence: ActionEvidence | undefined =
    stepReceipts.length > 0 ? stepReceipts[stepReceipts.length - 1]?.evidence : undefined;

  const batchOk = outcome === "ok" && stepReceipts.every((s) => s.ok);
  const receipt: BatchActionReceipt = {
    actionId,
    leaseId: control.leaseId,
    generation: control.generation,
    verb: "batch",
    ok: batchOk,
    startedAtMs,
    durationMs: totalMs,
    totalMs,
    outcome,
    ...(batchEffect ? { effect: batchEffect } : {}),
    ...(batchEvidence ? { evidence: batchEvidence } : {}),
    ...(idempotencyKey ? { idempotencyKey, idempotentReplay: false } : {}),
    url: pageMeta.url,
    title: pageMeta.title,
    ...(lastHttpStatus !== undefined ? { httpStatus: lastHttpStatus } : {}),
    ...(failureDetail ? { detail: failureDetail } : {}),
    steps: stepReceipts,
    networkReceipts: batchNetworkReceipts,
    apiExchanges: batchApiExchanges,
    ...(hasExtracted ? { extracted } : {}),
    ...(handoff ? { handoff } : {}),
  };
  // `redactSecrets` maps strings and plain containers only, so the receipt keeps its shape.
  return redactSecrets(receipt, ctx.secretVault);
}

export async function executeAction(
  control: BrowserControl,
  bridge: CdpSessionBridge | null,
  capture: NetworkCapture,
  step: ActionStep,
  options: ActOptions = {},
  ctx: ExecutorContext = {},
): Promise<ActReceipt> {
  if (options.signal?.aborted) {
    throw Object.assign(new Error("action_aborted"), { code: "aborted" });
  }
  const idempotencyKey = options.idempotencyKey?.trim() || undefined;
  if (idempotencyKey) {
    const ledger = resolveIdempotencyLedger(control, ctx);
    const payloadHash = computeActionPayloadHash({
      kind: "act",
      step,
      snapshotId: options.snapshotId ?? null,
    });
    const target = getStepTarget(step);
    const snapshotId = getStepSnapshotId(step, options.snapshotId);
    return runIdempotent({
      ledger,
      key: idempotencyKey,
      kind: "act",
      payloadHash,
      buildRefusal: (reason, detail) =>
        buildActIdempotencyRefusalReceipt(control, step, target, snapshotId, idempotencyKey, reason, detail),
      ...(options.throwOnRefusal
        ? {
            onLedgerFull: (detail: string): never => {
              throw new ActionRefusalError("idempotency_ledger_full", detail);
            },
          }
        : {}),
      run: async () => {
        const innerOptions: ActOptions = { ...options };
        delete innerOptions.idempotencyKey;
        const batch = await executeBatchCore(
          control,
          bridge,
          capture,
          [withExpect(step, options.expect)],
          innerOptions,
          ctx,
        );
        return buildActReceiptFromBatch(batch, step, options, idempotencyKey);
      },
    });
  }

  const batch = await executeBatchCore(
    control,
    bridge,
    capture,
    [withExpect(step, options.expect)],
    options,
    ctx,
  );
  return buildActReceiptFromBatch(batch, step, options);
}

function withExpect(step: ActionStep, expect: ActOptions["expect"]): ActionStep {
  if (!expect) return step;
  switch (step.op) {
    case "click":
    case "upload":
    case "fill":
    case "type":
    case "press":
    case "select":
      return step.expect ? step : { ...step, expect };
    default:
      return step;
  }
}
