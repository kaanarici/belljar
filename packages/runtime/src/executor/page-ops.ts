// SPDX-License-Identifier: Apache-2.0
import { realpathSync, statSync } from "node:fs";
import { isAbsolute, sep } from "node:path";
import type { ActionRefusalReason, ActionStep, BrowserControl } from "@belljar/contracts";
import {
  buildReadOnlyProbeExpression,
  ISOLATED_PRISTINE_DOM_HELPERS,
  type ReadOnlyDomProbe,
  type RefProbeResult,
  type RefScope,
} from "@belljar/engine/internal";
import type { CdpSessionBridge } from "../cdp-bridge.ts";
import type { NetworkCapture } from "../network-capture.ts";
import { humanizedWheelScroll } from "./humanize.ts";
import { guardInterference, type InputContext, pointerFor, prepareGuardedTarget } from "./ops.ts";
import { startGlobalPreObserver } from "./settle.ts";
import { ActionRefusalError, isFrameScoped, normalizeTarget, type PreActionState } from "./target.ts";

export async function executeSelect(
  input: InputContext,
  target: string,
  value: string,
): Promise<{ selected: string; pre: PreActionState; rerenderSurvived: boolean }> {
  const { control, expectedSnapshotId } = input;
  const { info } = await prepareGuardedTarget(input, target);

  const res = await control.evaluateIsolated<{ ok: boolean; selected?: string; error?: string }>(`(() => {
    ${ISOLATED_PRISTINE_DOM_HELPERS}
    const resolved = __belljarResolvePinned(${JSON.stringify(target)}, ${JSON.stringify(expectedSnapshotId ?? null)});
    if (!resolved.ok) return { ok: false, error: "target disappeared" };
    const el = resolved.entry.el;
    if (__pTag(el) !== "SELECT") return { ok: false, error: "target is not a <select>" };
    const wanted = ${JSON.stringify(value)};
    const options = __belljarP.selectOptions ? __belljarP.selectOptions.call(el) : el.options;
    let matched = null;
    for (let i = 0; i < options.length; i++) {
      const opt = options[i];
      if (opt.value === wanted || (__pText(opt) || "").trim() === wanted) {
        matched = opt;
        break;
      }
    }
    if (!matched) return { ok: false, error: "option not found: " + wanted };
    el.value = matched.value;
    el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    el.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
    return { ok: true, selected: matched.value };
  })()`);

  if (!res.ok) throw new Error(res.error ?? `select failed for ${target}`);
  return {
    selected: res.selected ?? value,
    pre: info.pre,
    rerenderSurvived: info.rerenderSurvived,
  };
}

type ScrollStep = Extract<ActionStep, { op: "scroll" }>;
interface ScrollPosition {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}

// Read and write through the same pinned element. The wheel path samples without mutating.
function scrollProbe(input: InputContext, step: ScrollStep, mode: "locate" | "read" | "apply") {
  return input.control.evaluateIsolated<
    | { ok: false; reason?: ActionRefusalReason; detail?: string }
    | (ScrollPosition & {
        ok: true;
        rerenderSurvived: boolean;
        scrollChanged: boolean;
        rect?: { cx: number; cy: number; width: number; height: number };
      })
  >(`(() => {
    ${ISOLATED_PRISTINE_DOM_HELPERS}
    const target = ${JSON.stringify(normalizeTarget(step.target) ?? null)};
    const expectedSnapshotId = ${JSON.stringify(input.expectedSnapshotId ?? null)};
    const y = ${JSON.stringify(step.y ?? null)};
    const deltaY = ${JSON.stringify(step.deltaY ?? null)};
    const resolved = target ? __belljarResolvePinned(target, expectedSnapshotId) : null;
    if (resolved && !resolved.ok) return {ok:false, reason:resolved.reason, detail:resolved.detail};
    const el = resolved ? resolved.entry.el : document.scrollingElement || document.documentElement;
    const before = Math.round(el.scrollTop);
    if (${mode === "apply"}) {
      if (target) {
        if (y !== null || deltaY !== null) {
          if (y !== null) el.scrollTop = y;
          else el.scrollTop += deltaY;
          el.dispatchEvent(new Event("scroll", { bubbles: false }));
        } else el.scrollIntoView({ behavior: "instant", block: "center" });
      } else if (y !== null) window.scrollTo(0, y);
      else if (deltaY !== null) window.scrollBy(0, deltaY);
    }
    const after = Math.round(el.scrollTop);
    return {
      ok: true,
      scrollTop: after,
      scrollHeight: Math.round(el.scrollHeight),
      clientHeight: Math.round(el.clientHeight),
      rerenderSurvived: Boolean(resolved?.rerenderSurvived),
      scrollChanged: after !== before || Boolean(target && y === 0),
      ...(${mode === "locate"} && resolved ? {rect: __belljarViewportRect(resolved.entry)} : {}),
    };
  })()`);
}

export async function executeScroll(input: InputContext, step: ScrollStep) {
  const { control, bridge, humanize, ctx, checkInterference } = input;
  const pre = await startGlobalPreObserver(control);
  const requirePosition = async (mode: "locate" | "apply") => {
    const result = await scrollProbe(input, step, mode);
    if (!result.ok)
      throw new ActionRefusalError(
        result.reason ?? "target_not_found",
        result.detail ?? `scroll target not found: ${step.target}`,
      );
    return result;
  };

  if (bridge && humanize?.scroll && (step.deltaY !== undefined || step.y !== undefined)) {
    const probe = await requirePosition("locate");
    const delta = step.deltaY ?? (step.y ?? probe.scrollTop) - probe.scrollTop;
    if (delta !== 0) {
      const { rect } = probe;
      const box = rect && rect.width > 0 && rect.height > 0 ? rect : undefined;
      await humanizedWheelScroll(bridge, pointerFor(ctx), delta, humanize, box, checkInterference);
      let last: ScrollPosition | undefined;
      for (let attempt = 0; attempt < 4; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 35));
        const next = await scrollProbe(input, step, "read");
        if (!next.ok) break;
        const stable = next.scrollTop === last?.scrollTop;
        last = next;
        if (stable && next.scrollTop !== probe.scrollTop) break;
      }
      if (last && last.scrollTop !== probe.scrollTop) {
        return { pre, value: position(last), scrollChanged: true, rerenderSurvived: probe.rerenderSurvived };
      }
    }
  }
  const result = await requirePosition("apply");
  return {
    pre,
    value: position(result),
    scrollChanged: result.scrollChanged,
    rerenderSurvived: result.rerenderSurvived,
  };
}

function position({ scrollTop, scrollHeight, clientHeight }: ScrollPosition) {
  return { scrollTop, scrollHeight, clientHeight };
}

export function runReadOnlyProbe<T>(
  control: BrowserControl,
  bridge: CdpSessionBridge | null,
  probe: ReadOnlyDomProbe,
): Promise<T> {
  return bridge
    ? bridge.runReadOnlyProbe<T>(probe)
    : control.evaluateIsolated<T>(buildReadOnlyProbeExpression(probe));
}

/** Ref table a probe resolves against: the same table this control's snapshots wrote. */
export function refScopeFor(control: BrowserControl, snapshotId: number | undefined): RefScope {
  if (control.role === "observer" || control.capability === "read") return { refs: "read_only" };
  return snapshotId === undefined ? { refs: "owner" } : { refs: "owner", snapshotId };
}

async function runRefProbe<T>(
  control: BrowserControl,
  bridge: CdpSessionBridge | null,
  probe: Extract<ReadOnlyDomProbe, { kind: "selector_exists" | "extract" }>,
): Promise<T> {
  const res = await runReadOnlyProbe<RefProbeResult<T>>(control, bridge, probe);
  if (!res.ok) throw new ActionRefusalError(res.reason, res.detail);
  return res.value;
}

async function pollUntil(
  check: () => Promise<boolean>,
  deadline: number,
  timeoutMessage: string,
): Promise<void> {
  while (Date.now() <= deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  if (!(await check())) throw new Error(timeoutMessage);
}

export async function executeWaitFor(
  control: BrowserControl,
  bridge: CdpSessionBridge | null,
  capture: NetworkCapture,
  step: Extract<ActionStep, { op: "waitFor" }>,
  scope: RefScope,
): Promise<boolean> {
  const timeoutMs = step.timeoutMs ?? 8_000;
  const deadline = Date.now() + timeoutMs;

  if (step.selector) {
    const probe: ReadOnlyDomProbe = { kind: "selector_exists", selector: step.selector, scope };
    await pollUntil(
      () => runRefProbe<boolean>(control, bridge, probe),
      deadline,
      `waitFor selector timed out after ${timeoutMs}ms: ${step.selector}`,
    );
  }
  if (step.text) {
    const probe: ReadOnlyDomProbe = { kind: "text_includes", text: step.text };
    await pollUntil(
      () => runReadOnlyProbe<boolean>(control, bridge, probe),
      deadline,
      `waitFor text timed out after ${timeoutMs}ms: ${step.text}`,
    );
  }
  if (step.networkIdle) {
    const settled = await capture.waitForNetworkIdle(step.idleMs ?? 60, Math.max(50, deadline - Date.now()));
    if (!settled) throw new Error(`waitFor networkIdle timed out after ${timeoutMs}ms`);
  }
  return true;
}

export function executeExtract(
  control: BrowserControl,
  bridge: CdpSessionBridge | null,
  step: Extract<ActionStep, { op: "extract" }>,
  scope: RefScope,
): Promise<unknown> {
  return runRefProbe(control, bridge, {
    kind: "extract",
    scope,
    ...(step.schema ? { schema: step.schema } : {}),
    ...(step.selector ? { selector: step.selector } : {}),
    ...(step.all !== undefined ? { all: step.all } : {}),
  });
}

export async function executeEval(control: BrowserControl, fn: string): Promise<unknown> {
  const trimmed = fn.trim();
  const isFunction = trimmed.startsWith("(") || trimmed.startsWith("async") || trimmed.startsWith("function");
  const expr = isFunction
    ? `(() => { const __fn = (${trimmed}); return typeof __fn === "function" ? __fn() : __fn; })()`
    : trimmed;
  return control.evaluateIsolated(expr);
}

/** Goes one entry back or forward in the active tab's history and waits until the page reports that URL. */
export async function executeHistory(
  control: BrowserControl,
  bridge: CdpSessionBridge | null,
  direction: "back" | "forward",
  timeoutMs: number,
): Promise<{ url: string; fromUrl: string }> {
  if (!bridge) throw new ActionRefusalError("unsupported_op", `${direction} needs a CDP-backed control`);
  const history = await bridge.send<{
    currentIndex?: number;
    entries?: Array<{ id?: number; url?: string }>;
  }>("Page.getNavigationHistory");
  const current = history.currentIndex ?? -1;
  const entries = history.entries ?? [];
  const entry = entries[direction === "back" ? current - 1 : current + 1];
  if (!entry || typeof entry.id !== "number") {
    throw new ActionRefusalError("target_not_found", `no ${direction} history entry`);
  }
  const fromUrl = entries[current]?.url ?? "";
  await bridge.send("Page.navigateToHistoryEntry", { entryId: entry.id });
  const deadline = Date.now() + timeoutMs;
  const timeout = () =>
    new Error(`${direction} navigation to ${entry.url ?? ""} timed out after ${timeoutMs}ms`);
  for (;;) {
    try {
      const loc = await runReadOnlyProbe<{ url: string }>(control, bridge, { kind: "page_location" });
      if (loc && loc.url === entry.url) return { url: loc.url, fromUrl };
    } catch (cause) {
      // A navigation can destroy the old document between probes.
      if (Date.now() > deadline) throw Object.assign(timeout(), { cause });
    }
    if (Date.now() > deadline) throw timeout();
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

const MAX_UPLOAD_FILES = 20;

/**
 * Real paths of `files`, each an absolute path to a regular file inside one of `roots` (after symlinks
 * resolve). Any `..` segment, relative path, missing file, or path outside every root is refused.
 */
export function confineUploadPaths(files: unknown, roots: readonly string[] | undefined): string[] {
  const refuse = (detail: string): never => {
    throw new ActionRefusalError("upload_path_refused", detail);
  };
  if (!Array.isArray(files) || files.length === 0) refuse("upload needs at least one file");
  if ((files as unknown[]).length > MAX_UPLOAD_FILES)
    refuse(`upload accepts at most ${MAX_UPLOAD_FILES} files`);
  const realRoots = (roots ?? []).flatMap((root) => {
    try {
      return [realpathSync(root)];
    } catch {
      return [];
    }
  });
  if (realRoots.length === 0) refuse("no upload roots are configured for this session");
  return (files as unknown[]).map((file) => {
    if (typeof file !== "string" || file.length === 0 || file.includes("\0"))
      return refuse("upload paths must be strings");
    if (!isAbsolute(file)) return refuse(`upload path must be absolute: ${file}`);
    if (file.split(/[\\/]+/).includes("..")) return refuse(`upload path may not contain "..": ${file}`);
    let real: string;
    try {
      real = realpathSync(file);
    } catch {
      return refuse(`upload file does not exist: ${file}`);
    }
    if (!realRoots.some((root) => real === root || real.startsWith(root.endsWith(sep) ? root : root + sep))) {
      return refuse(`upload path is outside every allowed root: ${file}`);
    }
    if (!statSync(real).isFile()) return refuse(`upload path is not a regular file: ${file}`);
    return real;
  });
}

export async function executeUpload(
  input: InputContext,
  target: string,
  files: readonly string[],
  mainControl: BrowserControl,
): Promise<{ pre: PreActionState; rerenderSurvived: boolean }> {
  const { control, expectedSnapshotId, timeoutMs } = input;
  // File inputs are routinely hidden behind a styled label, so only resolution and type are checked.
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const check = await control.evaluateIsolated<{
      ok: boolean;
      reason?: ActionRefusalReason;
      detail?: string;
      retry?: boolean;
    }>(`(() => {
      ${ISOLATED_PRISTINE_DOM_HELPERS}
      const res = __belljarResolvePinned(${JSON.stringify(target)}, ${JSON.stringify(expectedSnapshotId ?? null)});
      if (!res.ok) return { ok: false, reason: res.reason, detail: res.detail, retry: res.reason === "target_not_found" };
      const el = res.entry.el;
      if (__pTag(el) !== "INPUT" || (__pAttr(el, "type") || "").toLowerCase() !== "file") {
        return { ok: false, reason: "target_not_found", detail: "upload target is not an <input type=file>: " + ${JSON.stringify(target)} };
      }
      if (__pDisabled(el)) return { ok: false, reason: "target_disabled", detail: "upload target is disabled", retry: true };
      return { ok: true };
    })()`);
    if (check.ok) break;
    if (!check.retry || Date.now() > deadline) {
      throw new ActionRefusalError(
        check.reason ?? "target_not_found",
        check.detail ?? `upload target not found: ${target}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const pre = await startGlobalPreObserver(control);
  await guardInterference(input);
  if (!mainControl.setFileInputFiles) {
    throw new ActionRefusalError("unsupported_op", "upload needs a CDP-backed control");
  }
  const element = `(() => {
    ${ISOLATED_PRISTINE_DOM_HELPERS}
    const res = __belljarResolvePinned(${JSON.stringify(target)}, ${JSON.stringify(expectedSnapshotId ?? null)});
    if (!res.ok) return null;
    const el = res.entry.el;
    if (__pTag(el) !== "INPUT" || (__pAttr(el, "type") || "").toLowerCase() !== "file") return null;
    if (globalThis.__belljarActionObs) globalThis.__belljarActionObs.targetEl = el;
    return el;
  })()`;
  const set = await mainControl.setFileInputFiles(
    element,
    files,
    isFrameScoped(control) ? control.frameIndex : undefined,
  );
  if (!set)
    throw new ActionRefusalError("target_not_found", `upload target is not an <input type=file>: ${target}`);
  return { pre, rerenderSurvived: false };
}
