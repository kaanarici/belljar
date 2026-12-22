// SPDX-License-Identifier: Apache-2.0
import type * as Contracts from "@belljar/contracts";
import { ActionUnknownAfterDispatchError, ControlAuthError, LeaseExpiredError } from "@belljar/contracts";
import { CdpConnectionClosedError } from "@belljar/engine";
import type { CdpSessionBridge } from "../cdp-bridge.ts";
import type { NetworkCapture } from "../network-capture.ts";
import { dispatchInput, resolveStepTargeting, type StepTargeting, stepKinds } from "./dispatch.ts";
import {
  type ActionWindow,
  evaluateInput,
  evaluateScript,
  expectationBaseline,
  type StepResult,
} from "./effects.ts";
import type { ResolvedHumanizeConfig } from "./humanize.ts";
import { windowMayHearPressFirst } from "./listener-probe.ts";
import { executeExtract, executeHistory, executeWaitFor, refScopeFor, runReadOnlyProbe } from "./page-ops.ts";
import {
  createCrossDocNavTracker,
  disconnectActionObserver,
  PressInterruptedError,
  PressWithheldError,
} from "./settle.ts";
import * as Target from "./target.ts";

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

export function isInput(step: Contracts.ActionStep) {
  return stepKinds[step.op] === "input";
}

export interface BatchContext {
  control: Contracts.BrowserControl;
  bridge: CdpSessionBridge | null;
  capture: NetworkCapture;
  options: Contracts.BatchRunOptions;
  ctx: Target.ExecutorContext;
  humanize: ResolvedHumanizeConfig | null;
}

export interface BatchProgress {
  outcome: Contracts.TerminalOutcome;
  lastHttpStatus: number | undefined;
  settledMeta: StepResult["settledMeta"];
}

/** A step pins its observation window and human input sequence before resolving a target. */
interface StepAttempt extends BatchContext, ActionWindow {
  pinnedSnapshotId: number | undefined;
  checkInterference: () => void;
  dispatched: boolean;
  last: boolean;
  openActionWindow: () => void;
}

async function performStep(
  step: Contracts.ActionStep,
  attempt: StepAttempt,
  targeting: StepTargeting,
  progress: BatchProgress,
): Promise<StepResult> {
  const { control, bridge, capture, ctx, humanize, pinnedSnapshotId, checkInterference, last } = attempt;
  switch (step.op) {
    case "goto": {
      const beforeUrl = await runReadOnlyProbe<{ url: string; title: string }>(control, bridge, {
        kind: "page_location",
      })
        .then((m) => m.url)
        .catch(() => "");
      attempt.dispatched = true;
      const nav = await control.navigate(step.url, {
        ...(step.waitUntil ? { waitUntil: step.waitUntil } : {}),
        ...(step.timeoutMs !== undefined ? { timeoutMs: step.timeoutMs } : {}),
      });
      progress.lastHttpStatus = nav.status;
      ctx.onNavigation?.();
      if (nav.receipt.outcome !== "ok") {
        progress.outcome = nav.receipt.outcome;
        throw new Error(`goto ${step.url} failed: ${nav.receipt.outcome} (${nav.receipt.detail ?? ""})`);
      }

      return {
        value: { url: nav.finalUrl, status: nav.status, navMs: nav.navMs },
        effect: "confirmed",
        evidence: { urlChanged: nav.finalUrl !== beforeUrl },
        ...(nav.finalUrl ? { settledMeta: { url: nav.finalUrl, title: "" } } : {}),
      };
    }
    case "back":
    case "forward": {
      attempt.dispatched = true;
      const res = await executeHistory(control, bridge, step.op, step.timeoutMs ?? 10000);
      ctx.onNavigation?.();
      return {
        value: { url: res.url },
        effect: "confirmed",
        evidence: { urlChanged: res.url !== res.fromUrl },
        ...(res.url ? { settledMeta: { url: res.url, title: "" } } : {}),
      };
    }
    case "waitFor":
    case "extract": {
      const scope = refScopeFor(control, pinnedSnapshotId);
      const value =
        step.op === "waitFor"
          ? await executeWaitFor(control, bridge, capture, step, scope)
          : await executeExtract(control, bridge, step, scope);
      return { value, effect: "confirmed", evidence: {} };
    }
    case "eval":
      return evaluateScript(step.fn, attempt);
    default: {
      const heldBefore = await expectationBaseline(step, targeting.control);
      const isClickOrPress = step.op === "click" || step.op === "press";
      if (!isClickOrPress) attempt.openActionWindow();
      const input = await dispatchInput(
        step,
        targeting,
        {
          control: targeting.control,
          bridge,
          ctx,
          expectedSnapshotId: targeting.snapshotId,
          timeoutMs: step.timeoutMs ?? 3000,
          humanize,
          checkInterference,
          hasExpectation: "expect" in step && Boolean(step.expect),
          ...(capture.mainFrameId ? { mainFrameId: capture.mainFrameId } : {}),
          onBeforeInputDispatch: () => {
            attempt.openActionWindow();
            attempt.stepNetMark = capture.markActionStart();
            attempt.navTracker?.reset();
          },
        },
        control,
        attempt,
      );
      const result = await evaluateInput(
        step,
        targeting.control,
        input,
        attempt,
        last ? ctx.fusedSnapshot : undefined,
        heldBefore,
      );
      if (result.evidence.urlChanged) ctx.onNavigation?.();
      if (
        (step.op === "fill" || step.op === "type") &&
        step.secret !== undefined &&
        result.evidence.valueReadback !== undefined
      ) {
        // Never echo even a transformed readback of a secret field.
        result.evidence = { ...result.evidence, valueReadback: `[REDACTED:${step.secret}]` };
      }
      return result;
    }
  }
}

export async function executeStep(
  env: BatchContext,
  progress: BatchProgress,
  step: Contracts.ActionStep,
  index: number,
  last: boolean,
): Promise<Contracts.StepReceipt> {
  const { control, bridge, capture, options, ctx } = env;
  const started = performance.now();
  const target = Target.getStepTarget(step);
  const pinnedSnapshotId = Target.getStepSnapshotId(step, options.snapshotId);
  const rawOp = step && typeof step === "object" ? (step as { op?: unknown }).op : undefined;
  const base = () => ({
    index,
    op: (typeof rawOp === "string" ? rawOp : "unknown") as Contracts.ActionStep["op"],
    ...(target !== undefined ? { target } : {}),
    durationMs: Math.max(1, Math.round(performance.now() - started)),
  });
  const refuse = (error: Target.ActionRefusalError): Contracts.StepReceipt => {
    if (options.throwOnRefusal) throw error;
    return {
      ...base(),
      ok: false,
      outcome: "action_failed",
      effect: "refused",
      evidence: { reason: error.reason, ...(error instanceof PressWithheldError ? { notSent: true } : {}) },
      error: error.message,
    };
  };
  if (typeof rawOp !== "string" || !Object.hasOwn(stepKinds, rawOp)) {
    const msg =
      rawOp === undefined
        ? "Action step is missing required 'op' field"
        : `Unsupported action op: ${String(rawOp)}`;
    return refuse(new Target.ActionRefusalError("unsupported_op", msg));
  }
  const kind = stepKinds[step.op];
  if (control.role === "observer" && kind !== "read") {
    throw new ControlAuthError(
      "observer_mutation_forbidden",
      control.leaseId,
      `observer role cannot execute "${step.op}" step`,
    );
  }
  if (control.capability === "read" && kind !== "read") {
    throw new ControlAuthError(
      "capability_exceeded",
      control.leaseId,
      `read-only capability cannot execute "${step.op}" step`,
    );
  }

  const startHumanSeq = ctx.getHumanInteractionSeq?.() ?? 0;
  const checkInterference = () =>
    Target.assertHumanDidNotInterfere(ctx, startHumanSeq, options.expectedHumanInteractionSeq);
  let actionWindowOpened = false;
  const openActionWindow = () => {
    if (actionWindowOpened) return;
    actionWindowOpened = true;
    capture.beginActionWindow?.();
  };
  const attempt: StepAttempt = {
    ...env,
    pinnedSnapshotId,
    checkInterference,
    dispatched: false,
    last,
    openActionWindow,
    stepApiStart: capture.getExchangeCount(),
    stepDlStart: capture.downloads.receipts().length,
    stepNetMark: capture.markActionStart(),
    navTracker:
      step.op === "click" || step.op === "press" || step.op === "hover" || step.op === "upload"
        ? createCrossDocNavTracker(bridge, () => capture.mainFrameId)
        : null,
  };
  let ctl = control;
  try {
    if (kind === "input" || kind === "navigation") checkInterference();
    if (pinnedSnapshotId !== undefined && ctx.getLatestSnapshotId) {
      const latest = ctx.getLatestSnapshotId();
      if (latest !== pinnedSnapshotId) {
        throw new Target.ActionRefusalError(
          "stale_snapshot",
          `Snapshot ${pinnedSnapshotId} is stale (current is ${latest})`,
        );
      }
    }

    const targeting = await resolveStepTargeting(control, step, ctx, pinnedSnapshotId);
    ctl = targeting.control;
    const result = await performStep(step, attempt, targeting, progress);
    progress.settledMeta = result.settledMeta;
    const { settledMs, outcome, effect, evidence, value, expectFailure, rerenderSurvived } = result;
    const stepUrl = result.settledMeta?.url || undefined;
    const failed = Boolean(expectFailure) || (outcome !== undefined && outcome !== "ok");
    return {
      ...base(),
      ...(settledMs !== undefined ? { settledMs } : {}),
      ok: !failed,
      outcome: outcome ?? (expectFailure ? "action_failed" : "ok"),
      effect,
      evidence,
      ...(stepUrl ? { url: stepUrl } : {}),
      ...(rerenderSurvived ? { rerenderSurvived: true } : {}),
      ...(value !== undefined ? { value } : {}),
      ...(expectFailure ? { error: expectFailure } : {}),
    };
  } catch (error) {
    if (error instanceof ControlAuthError) throw error;
    await disconnectActionObserver(ctl);
    const withheld = error instanceof PressWithheldError ? error : undefined;
    // "Refused" promises that nothing was sent, so it needs proof that no page listener ran before the guard.
    const heard = withheld ? !withheld.inTop || (await windowMayHearPressFirst(bridge)) : false;
    if (error instanceof Target.ActionRefusalError && !heard) return refuse(error);
    const msg = error instanceof Error ? error.message : String(error);
    // Navigation may report uncertainty in a receipt even when the channel is still open.
    const transportLost = attempt.dispatched && isTransportBreakError(error, bridge);
    const unknown =
      transportLost ||
      heard ||
      error instanceof PressInterruptedError ||
      progress.outcome === "action_unknown_after_dispatch";
    return {
      ...base(),
      ok: false,
      outcome: unknown
        ? "action_unknown_after_dispatch"
        : progress.outcome !== "ok"
          ? progress.outcome
          : "action_failed",
      effect: unknown ? "unverifiable" : "refused",
      evidence: { reason: transportLost ? "transport_closed_after_dispatch" : msg },
      error: msg,
    };
  } finally {
    if (actionWindowOpened) capture.endActionWindow?.();
    attempt.navTracker?.dispose();
  }
}
