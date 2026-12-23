// SPDX-License-Identifier: Apache-2.0
// Runs steps one after another and writes down what each did.
import { randomUUID } from "node:crypto";
import type * as Contracts from "@belljar/contracts";
import {
  ActionRefusalError,
  ActionUnknownAfterDispatchError,
  ControlAuthError,
  defined,
  ignored,
  LeaseExpiredError,
  messageOf,
  PageNotRespondingError,
} from "@belljar/contracts";
import { CdpConnectionClosedError, type QuietBrowserControl, withPatience } from "@belljar/engine";
import { PAGE_READS, type RefProbeResult, type RefScope } from "@belljar/engine/internal";
import { detectHandoff } from "../handoff-detection.ts";
import { redactSecrets } from "../redaction.ts";
import type { Traffic } from "../traffic.ts";
import { pause } from "../waiting.ts";
import { type Pointer, paceOf } from "./hand.ts";
import { findDrop, sendInput } from "./input.ts";
import { type Aim, aimAt, describeTarget, observe, Place } from "./place.ts";
import { Departure, type Sent, Settlement, type SnapshotSlot, type StepResult } from "./settlement.ts";

const POLL_MS = 15;
/** A page that says nothing for this long ends the step, unless the step has a time of its own. */
const SILENCE_MS = 10_000;
/** One that is only busy for a moment is waited for, however little time the step has. */
const LEAST_SILENCE_MS = 3_000;
const HISTORY_POLL_MS = 25;
const HISTORY_TIMEOUT_MS = 10_000;
const WAIT_TIMEOUT_MS = 8_000;
const IDLE_MS = 60;

/** What each step does to the page: goes elsewhere, sends input, only looks, or whatever the caller's script does. */
const KINDS = {
  goto: "navigation",
  back: "navigation",
  forward: "navigation",
  reload: "navigation",
  click: "input",
  drag: "input",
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
} as const satisfies Record<Contracts.ActionStep["op"], string>;

/** For whoever has to write an action down before it is sent. */
export interface EffectGuard {
  /** Throws when somebody else took over. */
  readonly checkInterference: () => void;
  /** Finds the target of the step again, and throws when it is another one or gone. */
  readonly recheckTarget?: () => Promise<void>;
}

/** What the steps get from their session. */
export interface RunContext {
  readonly control: QuietBrowserControl;
  readonly traffic: Traffic;
  /** Chrome reports requests once this has settled. */
  readonly isWatching?: Promise<void>;
  readonly pointer: Pointer;
  readonly vault?: Contracts.SecretResolver;
  readonly principalId?: string;
  /** The session's own files: the only ones an `upload` step may send. */
  readonly filesDir: string | null;
  readonly humanize?: boolean | Contracts.HumanizeOptions;
  readonly latestSnapshotId: number;
  /** Takes a snapshot, for refs to name what a step could have meant. */
  readonly takeSnapshot?: () => Promise<unknown>;
  /** What people did in a live view so far. */
  readonly humanInputs: () => number;
  /** False once the turn was taken away. */
  readonly isLive: () => boolean;
  readonly onNavigation: () => void;
  /** Runs right before the first input of a step. If it throws, nothing was sent. */
  readonly beforeEffect?: (guard: EffectGuard) => Promise<void>;
  /** To be taken with the last look at the page. */
  readonly snapshot?: SnapshotSlot;
  /** Hears which control a role and a name have found. */
  readonly onFound?: (node: Contracts.SnapshotNode, as: "target" | "to") => void;
  readonly onStep?: (step: Contracts.ActionStep, receipt: Contracts.StepReceipt) => void;
}

/** The ref table reads of a step resolve against: the one the session's snapshots wrote. */
function scopeOf({ control }: RunContext, snapshotId: number | undefined): RefScope {
  return control.capability === "read" ? { refs: "read_only" } : { refs: "owner", snapshotId };
}

/** What was read, unless the ref it was to be read from means nothing any more. */
async function readingOf<T>(asked: Promise<RefProbeResult<T>>): Promise<T> {
  const reply = await asked;
  if (reply.ok) return reply.value;
  throw new ActionRefusalError(reply.reason, reply.detail);
}

async function poll(isTrue: () => Promise<boolean>, deadline: number, what: string): Promise<void> {
  while (!(await isTrue())) {
    if (Date.now() > deadline) throw new ActionRefusalError("timed_out", what);
    await pause(POLL_MS);
  }
}

async function waitFor(
  { selector, text, networkIdle, idleMs = IDLE_MS, timeoutMs = WAIT_TIMEOUT_MS }: StepOf<"waitFor">,
  run: RunContext,
  scope: RefScope,
): Promise<StepResult> {
  const deadline = Date.now() + timeoutMs;
  const late = (what: string) => `waitFor ${what} timed out after ${timeoutMs}ms`;
  if (selector)
    await poll(
      () => readingOf(run.control.call(PAGE_READS, "exists", { selector, scope })),
      deadline,
      `${late("selector")}: ${selector}`,
    );
  if (text)
    await poll(
      () => run.control.call(PAGE_READS, "includesText", text),
      deadline,
      `${late("text")}: ${text}`,
    );
  if (networkIdle && !(await run.traffic.settleAll(idleMs, Math.max(50, deadline - Date.now()))))
    throw new ActionRefusalError("timed_out", late("networkIdle"));
  return { value: true, effect: "confirmed", evidence: {} };
}

/** One entry back or forward, until the page says it is there. */
async function goThroughHistory(
  { op, timeoutMs = HISTORY_TIMEOUT_MS }: StepOf<"back" | "forward">,
  { control }: RunContext,
): Promise<StepResult> {
  const { currentIndex, entries } = await control.send<{
    currentIndex: number;
    entries: { id: number; url: string }[];
  }>("Page.getNavigationHistory");
  const from = entries[currentIndex]?.url;
  const to = entries[currentIndex + (op === "back" ? -1 : 1)];
  if (!to) throw new ActionRefusalError("target_not_found", `no ${op} history entry`);
  await control.send("Page.navigateToHistoryEntry", { entryId: to.id });
  for (const deadline = Date.now() + timeoutMs; ; await pause(HISTORY_POLL_MS)) {
    // The old document can go away between two looks.
    const page = await control.location().catch(ignored("steps: history"));
    if (page?.url === to.url)
      return { value: { url: to.url }, effect: "confirmed", evidence: { urlChanged: to.url !== from }, page };
    if (Date.now() > deadline)
      throw new ActionRefusalError(
        "timed_out",
        `${op} navigation to ${to.url} timed out after ${timeoutMs}ms`,
      );
  }
}

async function goTo(
  { waitUntil, timeoutMs, ...step }: StepOf<"goto" | "reload">,
  { control }: RunContext,
): Promise<StepResult> {
  const before = await control.location().catch(ignored("steps: goto"));
  const url = step.op === "goto" ? step.url : (before?.url ?? "The page");
  const options = { waitUntil, timeoutMs };
  const went = step.op === "goto" ? control.navigate(url, options) : control.reload(options);
  const { finalUrl, status, navMs, receipt, isLoading } = await went;
  const { outcome, detail = "" } = receipt;
  if (outcome === "ok")
    return {
      value: { url: finalUrl, status, navMs },
      effect: "confirmed",
      evidence: defined({ urlChanged: finalUrl !== before?.url, reason: isLoading && "still_loading" }),
    };
  const isUnknown = outcome === "action_unknown_after_dispatch";
  const reason = receipt.refusalReason ?? "navigation_failed";
  const isWhole = receipt.refusalReason !== undefined && reason !== "timed_out";
  const failure = isWhole ? detail : `${url} did not load: ${detail || `HTTP ${status}`}`;
  return { outcome, effect: isUnknown ? "unverifiable" : "refused", evidence: { reason }, failure };
}

/** Runs the caller's script next to the page: an expression, or a function to call. */
function runScript(fn: string, { control }: RunContext): Promise<unknown> {
  const code = fn.trim();
  const isFunction = /^(?:\(|async|function)/.test(code);
  const called = `(() => { const made = (${code}); return typeof made === "function" ? made() : made; })()`;
  return control.evaluateIsolated(isFunction ? called : code);
}

type StepOf<Op extends Contracts.ActionStep["op"]> = Extract<Contracts.ActionStep, { op: Op }>;

/** What a step may look at while it runs. */
interface Attempt {
  /** Something was sent that must not be sent twice. */
  isSent: boolean;
}

async function perform(
  step: Contracts.ActionStep,
  attempt: Attempt,
  isLast: boolean,
  options: Contracts.BatchRunOptions,
  run: RunContext,
  check: () => void,
): Promise<StepResult> {
  const { control, traffic } = run;
  const snapshotId = ("snapshotId" in step ? step.snapshotId : undefined) ?? options.snapshotId;
  if (snapshotId !== undefined && snapshotId !== run.latestSnapshotId)
    throw new ActionRefusalError(
      "stale_snapshot",
      `Snapshot ${snapshotId} is stale (current is ${run.latestSnapshotId})`,
    );
  if (KINDS[step.op] !== "input") await run.isWatching;
  switch (step.op) {
    case "goto":
    case "reload":
      attempt.isSent = true;
      return goTo(step, run).finally(run.onNavigation);
    case "back":
    case "forward":
      attempt.isSent = true;
      return goThroughHistory(step, run).finally(run.onNavigation);
    case "waitFor":
      return waitFor(step, run, scopeOf(run, snapshotId));
    case "extract": {
      const { op: _, ...wanted } = step;
      const value = await readingOf(
        control.call(PAGE_READS, "extract", { ...wanted, scope: scopeOf(run, snapshotId) }),
      );
      return { value, effect: "confirmed", evidence: {} };
    }
  }

  const departure = new Departure(control);
  const { sessionId: tab } = control;
  let aim: Aim = { place: new Place(control) };
  let frameId: string | undefined;
  let [downloadsBefore, receiptsBefore] = [0, 0];
  const begin = async () => {
    // Asked for before anything else of the step, so this is known by now.
    await run.isWatching;
    attempt.isSent = step.op !== "hover" && step.op !== "scroll" && step.op !== "eval";
    traffic.beginStep();
    departure.reset();
    downloadsBefore = traffic.downloads.count;
    receiptsBefore = control.log.receipts.total;
  };
  try {
    const { timeoutMs } = step as { timeoutMs?: number };
    const number = async () => void (await run.takeSnapshot?.());
    // Where to comes first: the page keeps that, while names found later would take the place of these.
    const drop =
      step.op === "drag"
        ? await findDrop(
            control,
            await aimAt(control, { target: step.to, timeoutMs }, snapshotId, number),
            timeoutMs,
          )
        : undefined;
    if (drop?.node) run.onFound?.(drop.node, "to");
    aim = await aimAt(control, "target" in step ? step : {}, snapshotId, number);
    const { place, node } = aim;
    if (place.frameIndex !== undefined) {
      const frame = control.targets.frame(place.frameIndex);
      frameId = frame.id;
      await traffic.watchFrame(frame.target);
    }
    if (node) run.onFound?.(node, "target");
    const expect = "expect" in step ? step.expect : undefined;
    // What the page shows already proves nothing when it shows it afterwards.
    const shown =
      expect && !expect.request ? place.call("waitPredicate", { ...expect, timeoutMs: 1 }) : undefined;
    const wasMet = (await shown?.catch(ignored("steps: expectation")))?.matched === true;
    let sent: Sent;
    if (step.op === "eval") {
      const before = await observe({ place }).catch(ignored("steps: eval"));
      await begin();
      const value = await runScript(step.fn, run);
      if (!before) return { value, effect: "unverifiable", evidence: {} };
      sent = { before, value, isUnheard: true };
    } else {
      sent = await sendInput(step, {
        ...run,
        aim,
        drop,
        pace: paceOf(run.humanize, options.humanize),
        check,
        begin,
        isPatient: options.settle !== false,
        notePress: () => departure.noteInput(),
        async guard(recheckTarget) {
          check();
          await run.beforeEffect?.({ checkInterference: check, recheckTarget });
          check();
        },
      });
    }
    departure.noteInputDone();
    const isInPage = place.frameIndex === undefined;
    const settlement = new Settlement({
      control,
      tab,
      traffic,
      departure,
      place,
      frameId,
      step,
      sent,
      run: options,
      wasMet,
      downloadsBefore,
      receiptsBefore,
      snapshot: isLast && isInPage && step.op !== "eval" ? run.snapshot : undefined,
    });
    const settled = await settlement.settle();
    const openedTab = await departure.describeOpened();
    const result = openedTab ? { ...settled, openedTab } : settled;
    if (result.evidence.urlChanged) run.onNavigation();
    const secret = "secret" in step && step.secret;
    if (!secret || result.evidence.valueReadback === undefined) return result;
    // Not even what the page made of it.
    return { ...result, evidence: { ...result.evidence, valueReadback: `[REDACTED:${secret}]` } };
  } catch (error) {
    await aim.place.call("disconnect").catch(ignored("steps: watch"));
    const { name, target = "" } = aim;
    if (name === undefined || !(error instanceof ActionRefusalError)) throw error;
    // The caller has never seen the ref it was found by.
    const detail = error.detail.replace(new RegExp(`@[en]${target.slice(2)}\\b`, "g"), name);
    throw new ActionRefusalError(error.reason, detail);
  } finally {
    traffic.endStep();
    departure.close();
  }
}

/** After this nobody can tell whether what was sent arrived. */
const isCutOff = (error: unknown, control: QuietBrowserControl) =>
  control.isClosed ||
  error instanceof CdpConnectionClosedError ||
  error instanceof LeaseExpiredError ||
  error instanceof ActionUnknownAfterDispatchError;

async function runStep(
  step: Contracts.ActionStep,
  index: number,
  isLast: boolean,
  options: Contracts.BatchRunOptions,
  run: RunContext,
): Promise<{ receipt: Contracts.StepReceipt; page?: StepResult["page"] }> {
  const { control } = run;
  const start = performance.now();
  const { op } = step;
  const receiptOf = ({
    failure: error,
    page,
    outcome = error ? "action_failed" : "ok",
    ...result
  }: StepResult) => ({
    page,
    receipt: defined({
      index,
      op,
      target: describeTarget(step),
      ...result,
      outcome,
      error,
      url: page?.url || undefined,
      durationMs: Math.max(1, Math.round(performance.now() - start)),
      ok: outcome === "ok",
      rerenderSurvived: result.rerenderSurvived || undefined,
    }),
  });
  const inputs = run.humanInputs();
  const check = () => {
    if (!run.isLive())
      throw new ActionRefusalError("controller_busy", "This action's turn was revoked before input");
    const now = run.humanInputs();
    const { expectedHumanInteractionSeq: expected = inputs } = options;
    if (now !== inputs || now !== expected)
      throw new ActionRefusalError(
        "human_activity_yield",
        `Human interaction seq advanced (${expected} -> ${now}); yielding control`,
      );
  };
  const attempt: Attempt = { isSent: false };
  try {
    const kind = KINDS[op];
    if (control.capability === "read" && kind !== "read") {
      const detail = `read-only capability cannot execute "${op}" step`;
      throw new ControlAuthError("capability_exceeded", control.leaseId, detail);
    }
    if (kind === "input" || kind === "navigation") check();
    const silenceMs = Math.max(LEAST_SILENCE_MS, (step as { timeoutMs?: number }).timeoutMs ?? SILENCE_MS);
    const done = await withPatience(silenceMs, () => perform(step, attempt, isLast, options, run, check));
    // What it did can no longer be read, whatever the network says.
    if (control.cdp.isLost(control.sessionId)) throw new PageNotRespondingError();
    return receiptOf(done);
  } catch (error) {
    if (error instanceof ControlAuthError) throw error;
    if (error instanceof PageNotRespondingError || control.cdp.isLost(control.sessionId)) {
      const { reason, detail } =
        error instanceof PageNotRespondingError ? error : new PageNotRespondingError();
      const { isSent } = attempt;
      const what = isSent ? `The ${op} was sent, so it may have worked` : `The ${op} was not sent`;
      const effect = isSent ? "unverifiable" : "refused";
      return receiptOf({ effect, evidence: { reason }, failure: `${detail}. ${what}` });
    }
    const failure = messageOf(error);
    if (error instanceof ActionRefusalError) {
      return receiptOf({ effect: "refused", evidence: { reason: error.reason }, failure });
    }
    if (!attempt.isSent || !isCutOff(error, control))
      return receiptOf({ effect: "refused", evidence: { reason: "step_failed" }, failure });
    const evidence = { reason: "transport_closed_after_dispatch" };
    return receiptOf({ outcome: "action_unknown_after_dispatch", effect: "unverifiable", evidence, failure });
  }
}

export async function runSteps(
  steps: readonly Contracts.ActionStep[],
  options: Contracts.BatchRunOptions,
  run: RunContext,
): Promise<Contracts.BatchActionReceipt> {
  const { control, traffic } = run;
  const startedAtMs = Date.now();
  const start = performance.now();
  const watched = { ...run, isWatching: traffic.watch() };
  const [receiptsFrom, exchangesFrom] = [control.log.receipts.total, traffic.cursor];
  const done: Contracts.StepReceipt[] = [];
  const extracted: Record<string, unknown> = {};
  let outcome: Contracts.TerminalOutcome = "ok";
  let detail: string | undefined;
  let page: StepResult["page"];
  for (const [index, step] of steps.entries()) {
    page = undefined;
    if (options.signal?.aborted) {
      if (outcome === "ok") outcome = "action_failed";
      detail = "action_aborted";
      break;
    }
    const { receipt, page: seen } = await runStep(step, index, index === steps.length - 1, options, watched);
    page = seen;
    if (!receipt.url && (steps.length > 1 || run.onStep)) {
      page ??= await control.location().catch(ignored("steps: location"));
      receipt.url = page?.url;
    }
    done.push(receipt);
    if (run.onStep) {
      await traffic.settleReads(100);
      run.onStep(step, redactSecrets(receipt, run.vault));
    }
    if (receipt.ok) {
      if (receipt.op === "extract") extracted[`step_${index}`] = receipt.value;
      continue;
    }
    detail = receipt.error;
    const isUnknown = receipt.outcome === "action_unknown_after_dispatch";
    if (isUnknown || outcome === "ok") outcome = receipt.outcome ?? "action_failed";
    // Nobody may go on after a write that may or may not have happened.
    if (isUnknown || options.stopOnError !== false) break;
  }
  await traffic.settleReads(300);
  if (options.settle !== false && steps.some(({ op }) => KINDS[op] === "input")) traffic.rest();

  page ??= await control.location().catch(ignored("steps: location"));
  const { url = "", title = "" } = page ?? {};
  const httpStatus = control.documentStatus;
  const handoff = options.checkHandoff ? await detectHandoff(control) : undefined;
  if (outcome === "ok" && handoff?.outcome) outcome = handoff.outcome;
  const { items: networkReceipts, dropped: droppedNetworkReceipts } =
    control.log.receipts.since(receiptsFrom);
  const { exchanges: apiExchanges, dropped: droppedApiExchanges } = traffic.exchangesSince(exchangesFrom);
  const totalMs = Math.max(1, Math.round(performance.now() - start));
  const { effect, evidence } = done.at(-1) ?? {};
  const receipt: Contracts.BatchActionReceipt = defined({
    actionId: randomUUID(),
    leaseId: control.leaseId,
    generation: control.generation,
    verb: "batch",
    ok: outcome === "ok" && done.every(({ ok }) => ok),
    outcome,
    detail,
    effect,
    evidence,
    startedAtMs,
    durationMs: totalMs,
    totalMs,
    url,
    title,
    httpStatus,
    handoff,
    steps: done,
    networkReceipts,
    apiExchanges,
    evidenceGap:
      droppedNetworkReceipts || droppedApiExchanges
        ? { droppedNetworkReceipts, droppedApiExchanges }
        : undefined,
    extracted: Object.keys(extracted).length ? extracted : undefined,
  });
  return redactSecrets(receipt, run.vault);
}

export async function runAct(
  step: Contracts.ActionStep,
  { expect, ...options }: Contracts.ActOptions,
  run: RunContext,
): Promise<Contracts.ActReceipt> {
  const batch = await runSteps([withExpect(step, expect)], options, run);
  const { actionId, leaseId, generation, url, title, handoff } = batch;
  const notRun = { index: 0, op: step.op, durationMs: batch.totalMs, ok: false, error: batch.detail };
  const done: Contracts.StepReceipt = batch.steps[0] ?? notRun;
  const { durationMs, settledMs, ok, rerenderSurvived, value, error, openedTab } = done;
  return defined({
    actionId,
    leaseId,
    generation,
    op: step.op,
    target: describeTarget(step),
    url,
    title,
    handoff,
    durationMs,
    settledMs,
    ok,
    rerenderSurvived,
    value,
    error,
    openedTab,
    snapshotId: ("snapshotId" in step ? step.snapshotId : undefined) ?? options.snapshotId,
    outcome: done.outcome ?? batch.outcome,
    effect: done.effect ?? "refused",
    evidence: done.evidence ?? {},
  });
}

/** The step as it runs: what the options expect counts where the step takes that and says nothing itself. */
export function withExpect(
  step: Contracts.ActionStep,
  expect: Contracts.ActionExpectation | undefined,
): Contracts.ActionStep {
  const takesOne = KINDS[step.op] === "input" && step.op !== "hover" && step.op !== "scroll";
  const hasOne = "expect" in step && step.expect;
  return expect && takesOne && !hasOne ? ({ ...step, expect } as Contracts.ActionStep) : step;
}

type Lease = { readonly leaseId: string; readonly generation: number };

/** The receipt of an action that never started. */
export function refusedActReceipt(
  { leaseId, generation }: Lease,
  step: Contracts.ActionStep,
  reason: Contracts.ActionRefusalReason,
  error: string,
): Contracts.ActReceipt {
  return {
    actionId: randomUUID(),
    leaseId,
    generation,
    op: step.op,
    target: describeTarget(step),
    durationMs: 0,
    ok: false,
    outcome: "action_failed",
    effect: "refused",
    evidence: { reason },
    url: "",
    title: "",
    error,
  };
}

export function refusedBatchReceipt(
  { leaseId, generation }: Lease,
  reason: Contracts.ActionRefusalReason,
  detail: string,
): Contracts.BatchActionReceipt {
  return {
    actionId: randomUUID(),
    leaseId,
    generation,
    verb: "batch",
    ok: false,
    startedAtMs: Date.now(),
    durationMs: 0,
    totalMs: 0,
    outcome: "action_failed",
    effect: "refused",
    evidence: { reason },
    url: "",
    title: "",
    detail,
    steps: [],
    networkReceipts: [],
    apiExchanges: [],
  };
}
