// SPDX-License-Identifier: Apache-2.0
// Reads whatever Belljar writes down (traces, receipts, tasks, transcripts, recordings) as one timeline of events.
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { ignored, isPlainObject } from "@belljar/contracts";

const MAX_SCREENSHOT_CHARS = 12 * 1024 * 1024;
const MAX_FRAME_BYTES = 8 * 1024 * 1024;
const MAX_FRAMES_BYTES = 32 * 1024 * 1024;

export interface TimelineEvent {
  readonly kind: "navigate" | "action" | "snapshot" | "http" | "note" | "tab" | "judge" | "goal";
  readonly label: string;
  readonly atMs?: number;
  readonly turn?: number;
  readonly stepIndex?: number;
  readonly target?: string;
  readonly status?: string | number;
  readonly ok?: boolean;
  readonly url?: string;
  readonly durationMs?: number;
  readonly bytes?: number;
  readonly detail?: string;
  /** A picture as a `data:` address. */
  readonly screenshot?: string;
  readonly frames?: readonly { readonly label: string; readonly image?: string }[];
}
export interface Timeline {
  readonly title: string;
  readonly source: string;
  readonly meta: [name: string, value: string][];
  readonly events: TimelineEvent[];
  readonly cards: [value: string | number, label: string][];
}

type Target = string | { ref?: string; x?: number; y?: number; role?: string; name?: string };
/** A record as it should be. Files may come from anywhere, so nothing may depend on it but what is shown as text. */
interface Rec
  extends Partial<
      Record<
        | ("kind" | "op" | "verb" | "effect" | "outcome" | "method" | "url" | "finalUrl" | "urlAfter")
        | ("ref" | "source" | "goal" | "reason" | "refusalReason" | "blockedReason" | "contentType" | "tree")
        | ("requestId" | "actionId" | "recordingId" | "tabId" | "filePath" | "code" | "verdict"),
        string
      >
    >,
    Partial<
      Record<
        | ("timestampMs" | "startedAtMs" | "atMs" | "durationMs" | "bytesReceived" | "estimatedTokens")
        | ("snapshotId" | "dropped" | "turn" | "stepIndex" | "costMicroUsd" | "cacheHits" | "frameCount")
        | ("firstOffsetMs" | "endOffsetMs" | "offsetMs" | "index"),
        number
      >
    >,
    Partial<Record<"ok" | "allowed" | "closed", boolean>>,
    Partial<Record<"step" | "receipt" | "judge" | "recording" | "trace" | "snapshot" | "metrics", Rec>>,
    Partial<Record<"steps" | "turns" | "transcript" | "receipts" | "frames" | "tabs", Rec[]>> {
  readonly [other: string]: unknown;
  readonly status?: string | number;
  readonly target?: Target;
  readonly targetDescriptor?: Target;
}

const lines = (...parts: unknown[]) =>
  parts
    .filter((part) => part !== undefined && part !== "")
    .map((part) => (typeof part === "string" ? part : JSON.stringify(part, null, 2)))
    .join("\n");

function named(target?: Target): string | undefined {
  if (!isPlainObject(target)) return target;
  const { ref, x, y, role = "*", name } = target;
  return ref ?? (x === undefined ? `${role}${name ? ` "${name}"` : ""}` : `(${x}, ${y})`);
}

function screenshotOf({ screenshot, screenshotBase64, screenshotPng }: Rec): string | undefined {
  const raw = String(screenshot ?? screenshotBase64 ?? screenshotPng ?? "");
  if (raw.length > MAX_SCREENSHOT_CHARS) return undefined;
  const [, mime = "png", data = raw] = /^data:image\/(png|jpeg|webp);base64,(.*)$/s.exec(raw) ?? [];
  const base64 = data.replace(/\s+/g, "");
  return /^[A-Za-z0-9+/]+={0,2}$/.test(base64) ? `data:image/${mime};base64,${base64}` : undefined;
}

/** A line of a trace, or one entry in the receipts of a session. */
function entry(rec: Rec): (Omit<TimelineEvent, "url"> & { url?: string }) | undefined {
  const { kind, method, status, effect, outcome, refusalReason: refusal } = rec;
  const isGood = status === undefined ? undefined : Number(status) < 400;
  if (kind === "http" || (rec.requestId && method)) {
    const { allowed = true, blockedReason, contentType, bytesReceived: bytes } = rec;
    const label = (method ?? "GET").toUpperCase();
    const detail = contentType && `content-type: ${contentType}`;
    if (allowed)
      return { kind: "http", label, status: status ?? "pending", ok: isGood === true, bytes, detail };
    return { kind: "http", label, status: `blocked: ${blockedReason ?? ""}`, ok: false, bytes, detail };
  }
  if (kind === "navigate") return { kind, label: kind, url: rec.finalUrl ?? rec.url, status, ok: isGood };
  if (kind === "gap") return { kind: "note", label: `${rec.dropped} missing (${rec.reason})`, ok: false };
  if (kind === "snapshot") {
    const { snapshotId = "?", estimatedTokens, tree: detail } = rec;
    return {
      kind,
      label: `snapshot #${snapshotId}`,
      status: estimatedTokens && `~${estimatedTokens} tokens`,
      detail,
    };
  }
  if (kind === "action") {
    const { step = {}, targetDescriptor, urlAfter: url } = rec;
    const [asked, found] = [named(step.target), named(targetDescriptor)];
    const target = [asked, found && `(${found})`].filter(Boolean).join(" ");
    const ok = effect !== "refused" && effect !== "failed";
    const detail = refusal && `refused: ${refusal}`;
    return { kind, label: step.op ?? kind, target, status: effect, ok, url, detail };
  }
  const label = rec.op ?? rec.verb;
  const result = effect ?? outcome;
  if (!label) return undefined;
  return {
    kind: label === "goto" ? "navigate" : "action",
    label,
    target: named(rec.target),
    status: result,
    ok: rec.ok ?? (result === undefined ? undefined : result === "ok"),
    detail: lines(rec.error, rec.detail, refusal),
  };
}

/** One step of a model, with what came of it. */
function receiptEvent(source: string, rec: Rec): TimelineEvent {
  const { receipt = rec, step = {}, costMicroUsd } = rec;
  const status = receipt.effect ?? receipt.outcome;
  const cost = costMicroUsd === undefined ? undefined : `${costMicroUsd} micro-USD`;
  const { evidence, error, value } = receipt;
  return {
    kind: "action",
    label: [source, receipt.op ?? step.op].filter(Boolean).join(" "),
    status,
    ok: receipt.ok ?? (!rec.error && status !== "refused" && status !== "failed"),
    target: rec.ref ?? named(receipt.target ?? step.target),
    url: receipt.url ?? rec.url,
    durationMs: receipt.durationMs,
    detail: lines(rec.instruction, rec.model, rec.usage, cost, evidence, error, value),
  };
}
const verdictEvent = ({ verdict, reason, checks, evidence }: Rec): TimelineEvent => ({
  kind: "judge",
  label: "Judge",
  status: verdict,
  ok: verdict === "pass",
  detail: lines(reason, checks, evidence),
});

const TRANSCRIPT = ["plan", "judge", "cache_replay", "stop", "handoff", "budget"];
/** A line of a transcript. What was said to the model stays out. */
function transcriptEvent(rec: Rec): TimelineEvent {
  const { turn = 0, stepIndex = 0, kind = "plan", error, url } = rec;
  const source = rec.source ?? (kind === "plan" ? "model" : kind === "cache_replay" ? "cache" : kind);
  const place = { turn, stepIndex, label: `Turn ${turn + 1} · Iteration ${stepIndex + 1} · ${source}` };
  const verdict = rec.verdict as Rec | undefined;
  if (kind === "judge" && verdict) return { ...verdictEvent(verdict), ...place };
  if (rec.receipt) return { ...receiptEvent(place.label, rec), turn, stepIndex };
  return {
    ...place,
    kind: kind === "judge" ? kind : "note",
    url,
    ok: !error && kind === "plan",
    status: (error as Rec | undefined)?.code,
    detail: lines(rec.model, rec.usage, rec.summary, rec.output, error),
  };
}

function readTask(task: Rec, { events, cards }: Timeline): void {
  const { turns = [], transcript = [], cacheHits = 0, judge, error } = task;
  const rate = `${Math.round((100 * cacheHits) / turns.length)}%`;
  if (turns.length) cards.push([rate, `cache hit rate (${cacheHits}/${turns.length} turns)`]);
  if (judge?.verdict) cards.push([judge.verdict, "judge verdict"]);
  const all = turns.length ? turns : [task];
  for (const [i, turn] of all.entries()) {
    const said = transcript.filter((line) => line.turn === (turn.turn ?? i));
    const goal = turn.goal ?? said[0]?.goal ?? "Task";
    events.push({
      kind: "goal",
      label: i ? `Follow-up ${i}: ${goal}` : `Goal: ${goal}`,
      status: turn.status,
      ok: turn.status === "completed",
      detail: lines(turn.summary, turn.output, turn.error),
    });
    events.push(...(said.length ? said : (turn.steps ?? [])).map(transcriptEvent));
    const verdict = turn.judge ?? (i === all.length - 1 ? judge : undefined);
    if (verdict && !said.some((line) => line.kind === "judge" && line.verdict))
      events.push(verdictEvent(verdict));
  }
  if (error && !all.at(-1)?.error)
    events.push({ kind: "note", label: "Task error", ok: false, detail: lines(error) });
}

/** A frame of a recording that lies beside its manifest, which cannot have any other file opened. */
function frameBeside(source: string, path: string, maxBytes: number): string | undefined {
  const dir = resolve(dirname(source));
  const isBeside = dirname(path) === "." || resolve(dirname(path)) === dir;
  if (!isBeside || !/\.jpe?g$/i.test(path) || /\\|(?:^|\/)\.\.(?:\/|$)/.test(path)) return undefined;
  try {
    const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = constants;
    const file = openSync(join(dir, basename(path)), O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    try {
      const stat = fstatSync(file);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > Math.min(maxBytes, MAX_FRAME_BYTES))
        return undefined;
      const jpeg = readFileSync(file);
      const isJpeg = jpeg.subarray(0, 3).toString("hex") === "ffd8ff";
      return isJpeg ? `data:image/jpeg;base64,${jpeg.toString("base64")}` : undefined;
    } finally {
      closeSync(file);
    }
  } catch (error) {
    // One that is missing still has its place in the timeline.
    ignored("view: frame")(error);
    return undefined;
  }
}

function readRecording({ frames = [], tabs = [], frameCount, recordingId }: Rec, timeline: Timeline): void {
  const { source, events, meta, cards } = timeline;
  const byTab = Map.groupBy(frames, ({ tabId }) => tabId);
  for (const tabId of byTab.keys()) if (!tabs.some((tab) => tab.tabId === tabId)) tabs.push({ tabId });
  cards.push([frameCount ?? frames.length, "frames"], [tabs.length, "tabs"]);
  meta.push(["recording", recordingId || "(none)"]);
  if (!tabs.length) events.push({ kind: "note", label: "No frames recorded" });
  let budget = MAX_FRAMES_BYTES;
  for (const { tabId, closed, firstOffsetMs, endOffsetMs, frameCount: count } of tabs) {
    const own = byTab.get(tabId) ?? [];
    const end = endOffsetMs === undefined ? "ongoing" : `${endOffsetMs} ms`;
    events.push({
      kind: "tab",
      label: tabId ? `Tab ${tabId}` : "Recording",
      status: closed ? "closed" : undefined,
      detail: `${firstOffsetMs ?? own[0]?.offsetMs ?? 0} ms to ${end} · ${count ?? own.length} frames`,
      frames: own.map(({ filePath = "", index = "?", offsetMs = "?" }) => {
        const image = frameBeside(source, filePath, budget);
        budget -= Math.ceil((image?.length ?? 0) * 0.75);
        return { label: `#${index} · ${offsetMs} ms`, image };
      }),
    });
  }
}

const USAGE = { calls: "model calls", totalTokens: "tokens", spentMicroUsd: "spend (micro-USD)" };

function read(value: unknown, timeline: Timeline): void {
  if (Array.isArray(value)) for (const one of value) read(one, timeline);
  if (!isPlainObject(value)) return;
  const rec: Rec = value;
  const { events, meta, cards } = timeline;
  const { kind, receipts, steps = [], metrics, error, recording = rec } = rec;
  const about = (...names: string[]) => {
    for (const name of names) if (rec[name]) meta.push([name, String(rec[name])]);
  };
  const add = (event: TimelineEvent) => void events.push(event);
  if (recording.frames && recording.recordingId !== undefined) return void readRecording(recording, timeline);
  for (const [name, label] of Object.entries(USAGE))
    if (metrics?.[name] !== undefined) cards.push([String(metrics[name]), label]);
  about("session");

  if (rec.turns && rec.steps) {
    about("status");
    readTask(rec, timeline);
  } else if (TRANSCRIPT.includes(kind ?? "") && rec.turn !== undefined) add(transcriptEvent(rec));
  else if (receipts) {
    for (const [i, receipt] of receipts.entries())
      add(receiptEvent(`replay ${i + 1}`, { receipt, step: steps[i] }));
    if (!receipts.length) add({ kind: "note", label: "replay", ok: rec.ok !== false, detail: lines(error) });
  } else if (rec.receipt || kind === "act" || kind === "replay" || (rec.actionId && rec.op && rec.evidence))
    add(receiptEvent(kind === "replay" ? kind : "act", rec));
  else if (kind === "observe" || kind === "extract" || rec.candidates || (metrics && "data" in rec)) {
    const isObserved = kind === "observe" || rec.candidates !== undefined;
    const label = isObserved ? "observe" : "extract";
    const detail = lines(rec.instruction, rec.model, isObserved ? rec.candidates : rec.data, error);
    add({ kind: "note", label, ok: rec.ok !== false && !error, url: rec.url, detail });
  } else if (kind === "header") about("traceId", "principalId", "startUrl", "format");
  else if (rec.trace) {
    about("leaseId", "reason", "outcome");
    read(rec.trace, timeline);
  } else if (rec.actions || rec.network) {
    about("leaseId", "principalId", "terminalOutcome");
    read(rec.actions, timeline);
    read(rec.network, timeline);
  } else if (rec.steps) {
    about("outcome", "url", "title");
    read(steps, timeline);
    if (rec.snapshot?.tree) read({ ...rec.snapshot, kind: "snapshot" }, timeline);
  } else {
    const event = entry(rec);
    const { url, durationMs, timestampMs, startedAtMs, atMs = timestampMs ?? startedAtMs } = rec;
    if (event) add({ durationMs, atMs, screenshot: screenshotOf(rec), ...event, url: event.url ?? url });
  }
}

/** Reads a JSON document, or a file with one on each line. */
export function parseTimeline(text: string, source: string): Timeline {
  const title = `Belljar session: ${basename(source)}`;
  const timeline: Timeline = { title, source, meta: [], events: [], cards: [] };
  try {
    read(JSON.parse(text), timeline);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    for (const [i, line] of text.split("\n").entries())
      try {
        if (line.trim()) read(JSON.parse(line), timeline);
      } catch (cause) {
        throw new Error(`${source}: line ${i + 1} is not valid JSON`, { cause });
      }
  }
  const { events } = timeline;
  if (!events.length) throw new Error(`${source}: no trace entries, receipts, or steps found`);
  // Where some have no time, the order of the file is the better one.
  if (events.every(({ atMs }) => atMs !== undefined)) events.sort((a, b) => (a.atMs ?? 0) - (b.atMs ?? 0));
  return timeline;
}
