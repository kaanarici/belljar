// SPDX-License-Identifier: Apache-2.0
import { type ActionStep, type BrowserControl, SecretVaultError } from "@belljar/contracts";
import { ISOLATED_PRISTINE_DOM_HELPERS } from "@belljar/engine/internal";
import type { CdpSessionBridge } from "../cdp-bridge.ts";
import { parseFrameRef } from "../snapshot.ts";
import {
  executeClick,
  executeFill,
  executeHover,
  executePointClick,
  executePress,
  executeType,
  type InputContext,
} from "./ops.ts";
import {
  confineUploadPaths,
  executeScroll,
  executeSelect,
  executeUpload,
  runReadOnlyProbe,
} from "./page-ops.ts";
import {
  ActionRefusalError,
  type ExecutorContext,
  frameScopedControl,
  isFrameScoped,
  isPointTarget,
  isQueryTarget,
  normalizeTarget,
  type PreActionState,
  resolveQueryTarget,
} from "./target.ts";

/** Where a step's target resolves: a selector or ref, possibly inside a cross-origin frame, or a point. */
export interface StepTargeting {
  /** Control whose isolated evals reach the target's document. */
  readonly control: BrowserControl;
  readonly target?: string;
  readonly point?: { x: number; y: number };
  readonly snapshotId?: number;
}

export async function resolveStepTargeting(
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

// An exhaustive policy keeps access checks, interference checks and settlement in agreement.
export const stepKinds = Object.freeze({
  goto: "navigation",
  back: "navigation",
  forward: "navigation",
  click: "input",
  hover: "input",
  upload: "input",
  fill: "input",
  type: "input",
  press: "input",
  select: "input",
  scroll: "input",
  waitFor: "read",
  extract: "read",
  eval: "script",
} as const satisfies Record<ActionStep["op"], "input" | "navigation" | "read" | "script">);

type InputOp = {
  [Op in ActionStep["op"]]: (typeof stepKinds)[Op] extends "input" ? Op : never;
}[ActionStep["op"]];
export type InputStep = Extract<ActionStep, { op: InputOp }>;

export interface InputResult {
  pre: PreActionState;
  rerenderSurvived: boolean;
  value?: unknown;
  expectedValue?: string;
  typedText?: string;
  scrollChanged?: boolean;
}

/** Mark only non-repeatable operations, after target and payload validation. */
export async function dispatchInput(
  step: InputStep,
  targeting: StepTargeting,
  input: InputContext,
  mainControl: BrowserControl,
  attempt: { dispatched: boolean },
): Promise<InputResult> {
  const { control, bridge, ctx, expectedSnapshotId, humanize } = input;
  const { target, point } = targeting;
  const requireTarget = (): string => {
    if (!target) throw new ActionRefusalError("target_not_found", `${step.op} step missing valid target`);
    return target;
  };
  switch (step.op) {
    case "click": {
      const at = point ?? requireTarget();
      attempt.dispatched = true;
      return typeof at === "string" ? executeClick(input, at) : executePointClick(input, at);
    }
    case "hover":
      return executeHover(input, point ?? requireTarget());
    case "upload": {
      const at = requireTarget();
      const files = confineUploadPaths(step.files, ctx.uploadRoots);
      attempt.dispatched = true;
      return executeUpload(input, at, files, mainControl);
    }
    case "fill":
    case "type": {
      const at = requireTarget();
      const text =
        step.secret !== undefined
          ? await resolveSecretText(control, bridge, ctx, step.secret)
          : step.op === "type"
            ? step.text
            : step.value;
      attempt.dispatched = true;
      const keyboard = step.op === "type" || humanize?.keyboard;
      const guarded =
        step.secret !== undefined && keyboard && bridge && !isFrameScoped(control)
          ? secretInputBridge(control, bridge, ctx, step.secret, at, expectedSnapshotId)
          : secretInputBridgeFor(control, bridge, step.secret);
      const binding = guarded === bridge ? input : { ...input, bridge: guarded };
      if (step.op === "fill") return { ...(await executeFill(binding, at, text)), expectedValue: text };
      return { ...(await executeType(binding, at, text, step.delayMs ?? 0)), typedText: text };
    }
    case "press":
      attempt.dispatched = true;
      return executePress(input, step.key, target);
    case "select": {
      const at = requireTarget();
      attempt.dispatched = true;
      const result = await executeSelect(input, at, step.value);
      return { ...result, value: result.selected, expectedValue: result.selected };
    }
    case "scroll":
      return executeScroll(input, target !== undefined ? { ...step, target } : step);
  }
}
