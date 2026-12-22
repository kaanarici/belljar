// SPDX-License-Identifier: Apache-2.0

import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { isPlainObject } from "@belljar/contracts";

export type TimelineKind = "navigate" | "action" | "snapshot" | "http" | "note" | "tab" | "judge" | "goal";

export interface TimelineEvent {
  kind: TimelineKind;
  label: string;
  turn?: number;
  stepIndex?: number;
  atMs?: number;
  target?: string;
  status?: string;
  ok?: boolean;
  url?: string;
  durationMs?: number;
  detail?: string;
  /** Validated `data:image/...;base64,` URI. */
  screenshot?: string;
  bytes?: number;
  frames?: Array<{ label: string; image?: string }>;
}

export interface Timeline {
  title: string;
  source: string;
  meta: Array<[string, string]>;
  events: TimelineEvent[];
  cards?: Array<[string, string]>;
}

export type Rec = Record<string, unknown>;
export const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);
export const num = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined;
const records = (v: unknown): Rec[] => (Array.isArray(v) ? v.filter(isPlainObject) : []);
const detail = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v, null, 2));
const lines = (...values: unknown[]) => values.map(detail).filter(Boolean).join("\n");

function usage(metrics: Rec, timeline: Timeline) {
  timeline.cards ??= [];
  const cards = timeline.cards;
  for (const [key, label] of Object.entries({
    calls: "model calls",
    totalTokens: "tokens",
    spentMicroUsd: "spend (micro-USD)",
  })) {
    const n = num(metrics[key]);
    if (n !== undefined) cards.push([String(n), label]);
  }
}

function receiptEvent(label: string, entry: Rec): TimelineEvent {
  const receipt = isPlainObject(entry.receipt) ? entry.receipt : entry;
  const step = isPlainObject(entry.step) ? entry.step : {};
  const op = str(receipt.op) ?? str(step.op);
  const status = str(receipt.effect) ?? str(receipt.outcome);
  const ok =
    typeof receipt.ok === "boolean"
      ? receipt.ok
      : !entry.error && status !== "refused" && status !== "failed";
  return {
    kind: "action",
    label: [label, op].filter(Boolean).join(" "),
    status,
    ok,
    target: str(entry.ref) ?? str(receipt.target) ?? str(step.target),
    url: str(receipt.url) ?? str(entry.url),
    durationMs: num(receipt.durationMs),
    detail: lines(
      entry.instruction,
      entry.model,
      entry.usage,
      num(entry.costMicroUsd) !== undefined ? `${entry.costMicroUsd} micro-USD` : undefined,
      receipt.evidence,
      receipt.error,
      receipt.value,
    ),
  };
}

function verdictEvent(judge: Rec): TimelineEvent {
  return {
    kind: "judge",
    label: "Judge",
    status: str(judge.verdict),
    ok: judge.verdict === "pass",
    detail: lines(judge.reason, judge.checks, judge.evidence),
  };
}

const transcriptKinds = new Set(["plan", "judge", "cache_replay", "stop", "handoff", "budget"]);

function transcriptEvent(entry: Rec): TimelineEvent {
  const turn = num(entry.turn) ?? 0;
  const stepIndex = num(entry.stepIndex) ?? 0;
  const source =
    str(entry.source) ??
    (entry.kind === "cache_replay"
      ? "cache"
      : entry.kind === "plan"
        ? "model"
        : (str(entry.kind) ?? "model"));
  const label = `Turn ${turn + 1} · Iteration ${stepIndex + 1} · ${source}`;
  const base = { turn, stepIndex, label, url: str(entry.url) };
  if (entry.kind === "judge" && isPlainObject(entry.verdict))
    return { ...verdictEvent(entry.verdict), ...base };
  if (isPlainObject(entry.receipt)) return { ...receiptEvent(label, entry), turn, stepIndex };
  return {
    ...base,
    kind: entry.kind === "judge" ? "judge" : "note",
    ok: !entry.error && entry.kind === "plan",
    status: isPlainObject(entry.error) ? str(entry.error.code) : undefined,
    detail: lines(entry.model, entry.usage, entry.summary, entry.output, entry.error),
  };
}

function taskEvents(task: Rec, timeline: Timeline) {
  const { events, meta } = timeline;
  timeline.cards ??= [];
  const cards = timeline.cards;
  const turns = records(task.turns);
  const transcript = records(task.transcript);
  const hits = num(task.cacheHits) ?? 0;
  const verdict = isPlainObject(task.judge) ? str(task.judge.verdict) : undefined;
  if (turns.length)
    cards.push([
      `${Math.round((100 * hits) / turns.length)}%`,
      `cache hit rate (${hits}/${turns.length} turns)`,
    ]);
  if (verdict) cards.push([verdict, "judge verdict"]);
  if (str(task.status)) meta.push(["status", String(task.status)]);
  if (!turns.length) turns.push(task);
  for (const [i, turn] of turns.entries()) {
    const id = num(turn.turn) ?? i;
    const entries = transcript.filter((entry) => entry.turn === id);
    const goal = str(turn.goal) ?? str(entries[0]?.goal) ?? "Task";
    events.push({
      kind: "goal",
      label: i ? `Follow-up ${i}: ${goal}` : `Goal: ${goal}`,
      status: str(turn.status),
      ok: turn.status === "completed",
      detail: lines(turn.summary, turn.output, isPlainObject(turn.error) ? turn.error.message : turn.error),
    });
    const iterations = entries.length ? entries : records(turn.steps);
    for (const entry of iterations) events.push(transcriptEvent(entry));
    const judge = turn.judge ?? (i === turns.length - 1 ? task.judge : undefined);
    if (isPlainObject(judge) && !entries.some((e) => e.kind === "judge" && isPlainObject(e.verdict)))
      events.push(verdictEvent(judge));
  }
  if (task.error && !turns.at(-1)?.error)
    events.push({ kind: "note", label: "Task error", ok: false, detail: detail(task.error) });
}

// Recorder exports place JPEGs beside the manifest. Accept a basename or the exact export path,
// never open an arbitrary manifest-supplied path. O_NOFOLLOW also rejects a replaced final link.
function thumbnail(source: string, path: string | undefined, remaining: number): string | undefined {
  if (!path || !/\.jpe?g$/i.test(path) || path.includes("\\") || path.split("/").includes("..")) return;
  const dir = resolve(dirname(source));
  if (dirname(path) !== "." && resolve(dirname(path)) !== dir) return;
  try {
    const fd = openSync(
      join(dir, basename(path)),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > Math.min(remaining, 8 * 1024 * 1024)) return;
      const bytes = readFileSync(fd);
      if (bytes[0] !== 255 || bytes[1] !== 216 || bytes[2] !== 255) return;
      return `data:image/jpeg;base64,${bytes.toString("base64")}`;
    } finally {
      closeSync(fd);
    }
  } catch {
    // Missing, remote and inaccessible frames still have a place in the timeline.
    return undefined;
  }
}

function recordingEvents(manifest: Rec, timeline: Timeline) {
  const frames = records(manifest.frames);
  const tabs = new Map(records(manifest.tabs).map((tab) => [str(tab.tabId), tab]));
  const groups = new Map<string | undefined, Rec[]>();
  for (const frame of frames) {
    const key = str(frame.tabId);
    if (!tabs.has(key)) tabs.set(key, {});
    const group = groups.get(key) ?? [];
    group.push(frame);
    groups.set(key, group);
  }
  timeline.cards ??= [];
  const cards = timeline.cards;
  cards.push([String(num(manifest.frameCount) ?? frames.length), "frames"], [String(tabs.size), "tabs"]);
  timeline.meta.push(["recording", str(manifest.recordingId) ?? "(none)"]);
  if (!tabs.size) timeline.events.push({ kind: "note", label: "No frames recorded" });
  let remaining = 32 * 1024 * 1024;
  for (const [key, tab] of tabs) {
    const group = groups.get(key) ?? [];
    const start = num(tab.firstOffsetMs) ?? num(group[0]?.offsetMs) ?? 0;
    const end = num(tab.endOffsetMs);
    timeline.events.push({
      kind: "tab",
      label: key ? `Tab ${key}` : "Recording",
      status: tab.closed === true ? "closed" : undefined,
      detail: `${start} ms to ${end === undefined ? "ongoing" : `${end} ms`} · ${num(tab.frameCount) ?? group.length} frames`,
      frames: group.map((frame) => {
        const image = remaining > 0 ? thumbnail(timeline.source, str(frame.filePath), remaining) : undefined;
        if (image) remaining -= Math.ceil(image.length * 0.75);
        return { label: `#${num(frame.index) ?? "?"} · ${num(frame.offsetMs) ?? "?"} ms`, image };
      }),
    });
  }
}

export function collectArtifact(value: Rec, timeline: Timeline): boolean {
  const manifest = isPlainObject(value.recording) ? value.recording : value;
  if (Array.isArray(manifest.frames) && typeof manifest.recordingId === "string") {
    recordingEvents(manifest, timeline);
    return true;
  }
  const { events } = timeline;
  if (isPlainObject(value.metrics)) usage(value.metrics, timeline);
  if (str(value.session)) timeline.meta.push(["session", String(value.session)]);
  if (Array.isArray(value.turns) && Array.isArray(value.steps)) {
    taskEvents(value, timeline);
  } else if (
    num(value.turn) !== undefined &&
    num(value.stepIndex) !== undefined &&
    transcriptKinds.has(str(value.kind) ?? "")
  ) {
    events.push(transcriptEvent(value));
  } else if (Array.isArray(value.receipts)) {
    const steps = records(value.steps);
    for (const [i, receipt] of records(value.receipts).entries()) {
      events.push(receiptEvent(`replay ${i + 1}`, { receipt, step: steps[i] }));
    }
    if (!value.receipts.length)
      events.push({ kind: "note", label: "replay", ok: value.ok !== false, detail: detail(value.error) });
  } else if (
    isPlainObject(value.receipt) ||
    value.kind === "act" ||
    value.kind === "replay" ||
    (str(value.actionId) && str(value.op) && isPlainObject(value.evidence))
  ) {
    events.push(receiptEvent(value.kind === "replay" ? "replay" : "act", value));
  } else if (
    value.kind === "observe" ||
    Array.isArray(value.candidates) ||
    value.kind === "extract" ||
    ("data" in value && isPlainObject(value.metrics))
  ) {
    const observe = value.kind === "observe" || Array.isArray(value.candidates);
    events.push({
      kind: "note",
      label: observe ? "observe" : "extract",
      ok: value.ok !== false && !value.error,
      url: str(value.url),
      detail: lines(value.instruction, value.model, observe ? value.candidates : value.data, value.error),
    });
  } else return false;
  return true;
}
