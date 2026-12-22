// SPDX-License-Identifier: Apache-2.0
import type { ActionStep, ActReceipt } from "@belljar/contracts";
import { BudgetExceededError, BudgetLedgerError } from "../budget/index.ts";
import { type ModelMessage, type ModelPort, type ModelUsage, SemanticError } from "../semantic/model.ts";
import {
  assertSecretAuthorized,
  assertStepSecretAuthorized,
  parseReplyObject,
  planStep,
  type SecretAuthorization,
  type SemanticPage,
  throwIfRefusal,
} from "../semantic/plan.ts";
import { agentReply, type ReplySchema } from "../semantic/reply-schema.ts";
import { type ExtractSchema, validateExtracted } from "../semantic/schema.ts";
import type { SemanticDriver } from "../semantic/session.ts";
import {
  type ActionCache,
  type ActionCacheDriftPolicy,
  type ActionCacheKey,
  cacheKeyFromUrl,
} from "./cache.ts";
import { type JudgeFn, type JudgeVerdict, redactActReceipt, runJudgeCheck } from "./judge.ts";

export const DEFAULT_AGENT_MAX_STEPS = 10;
export const MAX_AGENT_MAX_STEPS = 100;

export interface AgentHandoffCheck {
  readonly needed: boolean;
  readonly reason?: string;
  readonly kind?: string;
  readonly signal?: string;
}

export interface AgentDriver extends SemanticDriver {
  detectHandoff?(): Promise<AgentHandoffCheck>;
}

export type AgentRunStatus =
  | "completed"
  | "stopped"
  | "blocked_handoff"
  | "budget_exceeded"
  | "max_steps_exceeded"
  | "judge_rejected"
  | "drift_detected"
  | "failed";

export interface AgentStepRecord {
  readonly turn: number;
  readonly stepIndex: number;
  readonly source: "model" | "cache";
  readonly step: ActionStep;
  readonly receipt: ActReceipt;
  readonly ref?: string;
}

export interface AgentTranscriptEntry {
  readonly turn: number;
  readonly stepIndex: number;
  readonly kind: "plan" | "cache_replay" | "judge" | "handoff" | "budget" | "stop";
  readonly goal: string;
  readonly model?: string;
  readonly snapshotId?: number;
  readonly url?: string;
  readonly request?: readonly ModelMessage[];
  readonly reply?: string;
  readonly usage?: ModelUsage;
  readonly costMicroUsd?: number;
  readonly step?: ActionStep;
  readonly receipt?: ActReceipt;
  readonly output?: unknown;
  readonly summary?: string;
  readonly verdict?: JudgeVerdict;
  readonly error?: { readonly code: string; readonly message: string };
}

export interface AgentTurnResult {
  readonly turn: number;
  readonly goal: string;
  readonly status: AgentRunStatus;
  readonly output?: unknown;
  readonly summary?: string;
  readonly judge?: JudgeVerdict;
  readonly steps: readonly AgentStepRecord[];
  readonly cacheHits: number;
  readonly error?: { readonly code: string; readonly message: string };
}

export type MeteredModelCall = (
  model: ModelPort,
  request: readonly ModelMessage[],
  signal?: AbortSignal,
  replySchema?: ReplySchema,
) => Promise<{ reply: string; usage?: ModelUsage; costMicroUsd?: number }>;

export interface TurnRunContext {
  readonly driver: AgentDriver;
  readonly model: ModelPort;
  readonly callModel: MeteredModelCall;
  readonly buildMessages: (
    goal: string,
    page: SemanticPage,
    iter: number,
    schema: ExtractSchema | undefined,
    steps: readonly AgentStepRecord[],
  ) => ModelMessage[];
  readonly maxSteps: number;
  readonly cache: ActionCache | undefined;
  readonly driftPolicy: ActionCacheDriftPolicy;
  readonly judge: JudgeFn | undefined;
  readonly authorizeSecrets: Readonly<Record<string, SecretAuthorization>> | undefined;
  readonly signal: AbortSignal;
  readonly isStopped: () => boolean;
  readonly getStopReason: () => string;
  readonly transcript: AgentTranscriptEntry[];
}

interface TurnWork {
  readonly turn: number;
  readonly goal: string;
  readonly schema: ExtractSchema | undefined;
  startCacheKey: ActionCacheKey | null;
  readonly steps: AgentStepRecord[];
  readonly receipts: ActReceipt[];
  readonly verified: ActionStep[];
  cacheHits: number;
  /** Unusable replies in a row. */
  refusedReplies: number;
}

/** A model that keeps replying in the wrong format will not recover; one slip often does. */
const MAX_REFUSED_REPLIES = 2;
/** Fixed words: a refused reply can quote the page, and page text must never read as the caller's. */
const ASK_AGAIN: ModelMessage = {
  role: "user",
  content:
    "Your last reply was not used. It must be exactly one JSON object in one of the listed formats, using a ref from this page's elements.",
};

const codeOf = (e: unknown) =>
  e instanceof SemanticError || e instanceof BudgetExceededError || e instanceof BudgetLedgerError
    ? e.code
    : "agent_failed";
const msgOf = (e: unknown) => (e instanceof Error ? e.message : String(e));
const opt = <K extends string, V>(k: K, v: V | undefined) => (v === undefined ? {} : { [k]: v });
const errObj = (code: string, message: string) => ({ code, message });

const finish = (
  { turn, goal, steps, cacheHits }: TurnWork,
  status: AgentRunStatus,
  extra?: Partial<AgentTurnResult>,
): AgentTurnResult => ({ turn, goal, status, steps, cacheHits, ...extra });

const log = (
  ctx: TurnRunContext,
  { turn, goal }: TurnWork,
  stepIndex: number,
  kind: AgentTranscriptEntry["kind"],
  extra?: Partial<AgentTranscriptEntry>,
) => ctx.transcript.push({ turn, stepIndex, kind, goal, ...extra });

async function checkGuard(ctx: TurnRunContext, w: TurnWork, idx: number): Promise<AgentTurnResult | null> {
  if (ctx.isStopped()) {
    const error = errObj("stopped", ctx.getStopReason());
    log(ctx, w, idx, "stop", { error });
    return finish(w, "stopped", { error });
  }
  const handoff = ctx.driver.detectHandoff ? await ctx.driver.detectHandoff() : null;
  if (!handoff?.needed) return null;
  const error = errObj("blocked_handoff", handoff.reason ?? handoff.kind ?? "handoff_required");
  log(ctx, w, idx, "handoff", { error });
  return finish(w, "blocked_handoff", { error });
}

async function evaluateJudge(
  ctx: TurnRunContext,
  w: TurnWork,
  idx: number,
  page: SemanticPage,
  hasOut: boolean,
  output: unknown,
): Promise<{ status: AgentRunStatus; judge?: JudgeVerdict; error?: { code: string; message: string } }> {
  if (ctx.isStopped()) return { status: "stopped" as const, error: errObj("stopped", ctx.getStopReason()) };
  if (!ctx.judge) return { status: "completed" as const };
  const loc = { snapshotId: page.snapshotId, url: page.url };
  try {
    const res = await runJudgeCheck(
      ctx.judge,
      { goal: w.goal, ...(hasOut ? { output } : {}), page, receipts: w.receipts, signal: ctx.signal },
      ctx.callModel,
    );
    log(ctx, w, idx, "judge", { ...loc, ...res.trace, verdict: res.verdict });
    return { status: res.status, judge: res.verdict, ...opt("error", res.error) };
  } catch (e) {
    const stopped = ctx.isStopped();
    const error = stopped ? errObj("stopped", ctx.getStopReason()) : errObj(codeOf(e), msgOf(e));
    const isBudget = !stopped && e instanceof BudgetExceededError;
    log(ctx, w, idx, stopped ? "stop" : isBudget ? "budget" : "judge", { ...loc, error });
    return {
      status: (stopped ? "stopped" : isBudget ? "budget_exceeded" : "failed") as AgentRunStatus,
      error,
    };
  }
}

async function replayCacheIfHit(ctx: TurnRunContext, w: TurnWork, initialPage: SemanticPage) {
  const hit = ctx.cache && w.startCacheKey ? ctx.cache.lookup(w.startCacheKey) : undefined;
  if (!hit || !ctx.cache || !w.startCacheKey) return { kind: "miss" as const };
  for (let i = 0; i < hit.steps.length; i++) {
    const step = hit.steps[i];
    if (!step) continue;
    const guard = i === 0 ? null : await checkGuard(ctx, w, i);
    if (guard) return { kind: "terminal" as const, result: guard };
    const page = i === 0 ? initialPage : await ctx.driver.snapshot();
    const loc = { snapshotId: page.snapshotId, url: page.url, step };
    try {
      assertStepSecretAuthorized(step, page, ctx.authorizeSecrets);
    } catch (e) {
      const error = errObj(codeOf(e), msgOf(e));
      log(ctx, w, i, "cache_replay", { ...loc, error });
      return { kind: "terminal" as const, result: finish(w, "failed", { error }) };
    }
    const receipt = await ctx.driver.act(step);
    w.steps.push({ turn: w.turn, stepIndex: i, source: "cache", step, receipt });
    w.receipts.push(receipt);
    log(ctx, w, i, "cache_replay", { ...loc, receipt: redactActReceipt(receipt) });
    if (!receipt.ok) {
      ctx.cache.invalidate(w.startCacheKey);
      if (ctx.driftPolicy === "replan") return { kind: "replan" as const };
      const error = errObj(
        "drift_detected",
        receipt.error ?? `cached step ${i + 1} failed (${receipt.effect})`,
      );
      return { kind: "terminal" as const, result: finish(w, "drift_detected", { error }) };
    }
    w.verified.push(step);
  }
  return { kind: "replayed" as const, count: hit.steps.length };
}

function parseReply(
  reply: string,
):
  | { kind: "action"; rawStep: unknown }
  | { kind: "done"; hasOutput: boolean; output: unknown; summary?: string }
  | { kind: "blocked"; reason: string } {
  const obj = parseReplyObject(reply);
  throwIfRefusal(obj);
  const bad = (why: string) => new SemanticError("model_output_invalid", `agent reply refused: ${why}`);
  const only = (...allowed: string[]) => {
    for (const k of Object.keys(obj)) if (!allowed.includes(k)) throw bad(`unexpected field "${k}"`);
  };
  if (Object.hasOwn(obj, "action")) {
    only("action");
    return { kind: "action", rawStep: obj.action };
  }
  if (obj.done === true) {
    only("done", "output", "summary");
    if (obj.summary !== undefined && typeof obj.summary !== "string") throw bad("summary must be a string");
    const summary = typeof obj.summary === "string" ? obj.summary : undefined;
    return {
      kind: "done",
      hasOutput: Object.hasOwn(obj, "output"),
      output: obj.output,
      ...opt("summary", summary),
    };
  }
  if (obj.blocked === true) {
    only("blocked", "reason");
    if (typeof obj.reason !== "string" || !obj.reason.trim())
      throw bad("blocked requires a non-empty reason");
    return { kind: "blocked", reason: obj.reason.trim() };
  }
  throw bad('expected {"action":...}, {"done":true,...}, or {"blocked":true,"reason":...}');
}

function validateDone(schema: ExtractSchema, page: SemanticPage, hasOut: boolean, output: unknown): void {
  if (!hasOut) throw new SemanticError("model_output_invalid", 'agent done reply requires "output"');
  const hrefs = new Set(Object.values(page.nodes).flatMap((n) => (n.href === undefined ? [] : [n.href])));
  const bad = validateExtracted(schema, output, hrefs);
  if (bad.length > 0)
    throw new SemanticError("model_output_invalid", `agent output refused: ${bad.slice(0, 5).join("; ")}`);
}

async function runModelStep(
  ctx: TurnRunContext,
  w: TurnWork,
  page: SemanticPage,
  iter: number,
): Promise<AgentTurnResult | null> {
  const idx = w.steps.length;
  const request = ctx.buildMessages(w.goal, page, iter, w.schema, w.steps);
  if (w.refusedReplies > 0) request.push(ASK_AGAIN);
  const base = { model: ctx.model.id, snapshotId: page.snapshotId, url: page.url, request };
  let meta: Partial<AgentTranscriptEntry> = {};
  try {
    const inv = await ctx.callModel(ctx.model, request, ctx.signal, agentReply(page, w.schema));
    meta = { reply: inv.reply, ...opt("usage", inv.usage), ...opt("costMicroUsd", inv.costMicroUsd) };
    const parsed = parseReply(inv.reply);
    if (parsed.kind === "blocked") {
      const error = errObj("blocked_handoff", parsed.reason);
      log(ctx, w, idx, "plan", { ...base, ...meta, error });
      return finish(w, "blocked_handoff", { error });
    }
    if (parsed.kind === "done") {
      if (w.schema) validateDone(w.schema, page, parsed.hasOutput, parsed.output);
      const out = {
        ...(parsed.hasOutput ? { output: parsed.output } : {}),
        ...opt("summary", parsed.summary),
      };
      log(ctx, w, idx, "plan", { ...base, ...meta, ...out });
      const j = await evaluateJudge(ctx, w, idx, page, parsed.hasOutput, parsed.output);
      if (j.status !== "completed")
        return finish(w, j.status, { ...opt("judge", j.judge), ...opt("error", j.error) });
      if (ctx.cache && w.startCacheKey && w.verified.length > 0 && w.cacheHits === 0)
        ctx.cache.record(w.startCacheKey, w.verified);
      return finish(w, "completed", { ...out, ...opt("judge", j.judge) });
    }
    const planned = planStep(parsed.rawStep, page);
    assertSecretAuthorized(planned, page, ctx.authorizeSecrets);
    if (ctx.isStopped()) {
      const error = errObj("stopped", ctx.getStopReason());
      log(ctx, w, idx, "stop", { ...base, ...meta, error });
      return finish(w, "stopped", { error });
    }
    w.refusedReplies = 0;
    const { step, ref } = planned;
    const receipt = await ctx.driver.act(step);
    if (receipt.effect === "refused" && receipt.evidence.reason === "ambiguous_ref") {
      throw new SemanticError("ambiguous_target", receipt.error ?? "executor found several matches");
    }
    w.steps.push({ turn: w.turn, stepIndex: idx, source: "model", step, receipt, ref });
    w.receipts.push(receipt);
    if (receipt.ok) w.verified.push(step);
    log(ctx, w, idx, "plan", { ...base, ...meta, step, receipt: redactActReceipt(receipt) });
    return null;
  } catch (e) {
    const stopped = ctx.isStopped();
    const error = stopped ? errObj("stopped", ctx.getStopReason()) : errObj(codeOf(e), msgOf(e));
    const isBudget = !stopped && e instanceof BudgetExceededError;
    log(ctx, w, idx, stopped ? "stop" : isBudget ? "budget" : "plan", { ...base, ...meta, error });
    if (!stopped && error.code === "model_output_invalid" && w.refusedReplies < MAX_REFUSED_REPLIES) {
      w.refusedReplies++;
      return null;
    }
    return finish(w, stopped ? "stopped" : isBudget ? "budget_exceeded" : "failed", { error });
  }
}

export async function executeAgentTurn(
  ctx: TurnRunContext,
  turn: number,
  goal: string,
  schema: ExtractSchema | undefined,
): Promise<AgentTurnResult> {
  const w: TurnWork = {
    turn,
    goal,
    schema,
    startCacheKey: null,
    steps: [],
    receipts: [],
    verified: [],
    cacheHits: 0,
    refusedReplies: 0,
  };
  const pre = await checkGuard(ctx, w, 0);
  if (pre) return pre;
  const initialPage = await ctx.driver.snapshot();
  w.startCacheKey = ctx.cache ? cacheKeyFromUrl(initialPage.url, goal) : null;
  const cached = await replayCacheIfHit(ctx, w, initialPage);
  if (cached.kind === "terminal") return cached.result;
  if (cached.kind === "replayed") {
    w.cacheHits = 1;
    if (!schema) {
      const summary = `Replayed ${cached.count} cached step(s)`;
      if (!ctx.judge) return finish(w, "completed", { summary });
      const j = await evaluateJudge(ctx, w, w.steps.length, await ctx.driver.snapshot(), false, undefined);
      return finish(w, j.status, {
        ...(j.status === "completed" ? { summary } : {}),
        ...opt("judge", j.judge),
        ...opt("error", j.error),
      });
    }
  }
  let reuse = cached.kind === "miss";
  for (let iter = 0; iter < ctx.maxSteps; iter++) {
    const guard = reuse ? null : await checkGuard(ctx, w, w.steps.length);
    if (guard) return guard;
    const page = reuse ? initialPage : await ctx.driver.snapshot();
    reuse = false;
    const terminal = await runModelStep(ctx, w, page, iter);
    if (terminal) return terminal;
  }
  return finish(w, "max_steps_exceeded", {
    error: errObj("max_steps_exceeded", `agent reached maxSteps (${ctx.maxSteps}) without completing goal`),
  });
}
