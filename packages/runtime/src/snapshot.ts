// SPDX-License-Identifier: Apache-2.0
// What a page looks like to a model: its elements as lines of text, or what changed since it last looked.
import {
  attachSnapshotHelpers,
  defined,
  ignored,
  MAX_SEARCH_TOKENS,
  MAX_SNAPSHOT_NODES,
  type PageSnapshot,
  SNAPSHOT_NODES,
  type SnapshotOptions,
  type SnapshotProvenanceSummary,
} from "@belljar/contracts";
import type { QuietBrowserControl } from "@belljar/engine";
import type { CrossOriginFramePlaceholder, RawSnapshotResult, RefScope } from "@belljar/engine/internal";
import { assertSnapshotBudget, estimateTokens, trimTree } from "./snapshot-budget.ts";
import { snapshotDiff } from "./snapshot-diff.ts";
import { type Lengths, REF, shorten, writeLine } from "./snapshot-lines.ts";
import { scanSnapshot } from "./snapshot-search.ts";
import { interactiveTree, nodesOn, projectSnapshotQuery } from "./snapshot-tree.ts";

/** What was read of a page, its lines written. Text is whole in them. */
type ReadPage = Omit<RawSnapshotResult, "lines" | "documentId"> & {
  readonly lines: readonly string[];
  readonly documentId?: number;
};
type Mutable<T> = { -readonly [K in keyof T]: T[K] };

/** `@fKeN` -> frame `K` and its in-frame ref `@eN`. */
export function parseFrameRef(ref: string): { frameIndex: number; ref: string } | undefined {
  const [, frame, inner] = /^@f(\d+)(e\d+)$/.exec(ref) ?? [];
  return frame ? { frameIndex: Number(frame), ref: `@${inner}` } : undefined;
}

const LEAST_NODES_IN_FRAME = 50;
const MAX_FRAME_NESTING = 3;
/** So close must a frame be to its `<iframe>` to be taken for the one in it. */
const SAME_PLACE_PX = 4;

type LookOptions = SnapshotOptions & { readonly search?: string; readonly contextLines?: number };
type Limited = LookOptions & { readonly maxNodes: number };
/** Whoever asks for something is told about the whole page, and so the answer gets a limit instead. */
export function withLimits(options: LookOptions): Limited {
  const isAsking = options.search !== undefined || Boolean(options.query?.trim());
  const { maxNodes, budgetTokens = isAsking && maxNodes === undefined ? MAX_SEARCH_TOKENS : undefined } =
    options;
  return { ...options, maxNodes: maxNodes ?? (isAsking ? MAX_SNAPSHOT_NODES : SNAPSHOT_NODES), budgetTokens };
}
/** What the page is asked for. Where nobody named a limit, it may go a little beyond ours to its end. */
export function toWalk(asked: LookOptions): LookOptions {
  const options = withLimits(asked);
  const isOurs = asked.maxNodes === undefined && options.maxNodes === SNAPSHOT_NODES;
  return isOurs ? { ...options, maxNodes: undefined } : options;
}

type Frame = Awaited<ReturnType<QuietBrowserControl["targets"]["listFrames"]>>[number];

/** Which frame is in which `<iframe>`: the one at its place, or the only one left for the only place left. */
function matchFrames(places: readonly CrossOriginFramePlaceholder[], frames: readonly Frame[]) {
  const matched = new Map<CrossOriginFramePlaceholder, number>();
  const free = new Set(frames);
  for (const place of places) {
    const distance = ({ ownerRect: is }: Frame) => {
      const { x, y, width, height } = place.rect;
      return is
        ? Math.max(...[is.x - x, is.y - y, is.width - width, is.height - height].map(Math.abs))
        : Number.POSITIVE_INFINITY;
    };
    const [nearest] = [...free].sort((a, b) => distance(a) - distance(b));
    if (!nearest || distance(nearest) > SAME_PLACE_PX) continue;
    free.delete(nearest);
    matched.set(place, nearest.frameIndex);
  }
  const left = places.filter((place) => !matched.has(place));
  const [[place], [frame]] = [left, [...free]];
  if (left.length === 1 && free.size === 1 && place && frame) matched.set(place, frame.frameIndex);
  return matched;
}

/** A frame as a part of the page around it: indented, its refs named after it, its places seen from outside. */
function embed(
  frame: ReadPage,
  index: number,
  { depth, content, framePath }: CrossOriginFramePlaceholder,
): ReadPage {
  const named = (ref: string) => ref.replace("@e", `@f${index}e`);
  const pad = "  ".repeat(depth);
  const [title = "", ...rest] = frame.lines;
  const lines = [title.replace(/^page /, "frame "), ...rest];
  const nodes = Object.entries(frame.nodes).map(([ref, node]) => {
    const { rect } = node;
    const moved = rect && {
      ...rect,
      x: Math.round(rect.x + content.x),
      y: Math.round(rect.y + content.y),
    };
    const path = [...framePath, ...(node.framePath ?? [])];
    return [named(ref), { ...node, ref: named(ref), framePath: path, rect: moved }] as const;
  });
  return {
    ...frame,
    lines: lines.map((line) => pad + line.replace(REF, named)),
    nodes: Object.fromEntries(nodes),
  };
}

/** Puts what is in frames of other sites where the page only says that there is one. Never fails for a frame. */
async function withFrames(
  control: QuietBrowserControl,
  page: ReadPage,
  options: Limited,
  scope: RefScope,
  write: (raw: RawSnapshotResult, maxNodes?: number) => ReadPage,
): Promise<ReadPage> {
  if (!page.crossOriginFrames?.length) return page;
  const frames = (await control.targets.listFrames().catch(ignored("snapshot: frames"))) ?? [];
  const fill = async (doc: ReadPage, index?: number, level = 1): Promise<ReadPage> => {
    const { crossOriginFrames: places = [], ...rest } = doc;
    const whole: Mutable<ReadPage> = rest;
    if (level > MAX_FRAME_NESTING) return doc;
    const children = frames.filter(({ parentFrameIndex }) => parentFrameIndex === index);
    const maxNodes = Math.max(LEAST_NODES_IN_FRAME, options.maxNodes - doc.nodeCount);
    const inner = new Map<number, ReadPage>();
    const read = async ([place, frameIndex]: [CrossOriginFramePlaceholder, number]) => {
      const frame = await control
        .walk({ ...options, maxNodes }, scope, frameIndex)
        .catch(ignored("snapshot: frame"));
      if (frame)
        inner.set(
          place.line,
          embed(await fill(write(frame, maxNodes), frameIndex, level + 1), frameIndex, place),
        );
    };
    await Promise.all([...matchFrames(places, children)].map(read));
    whole.lines = doc.lines.flatMap((line, i) => inner.get(i)?.lines ?? line);
    for (const [, frame] of [...inner].sort(([a], [b]) => a - b)) {
      whole.nodes = { ...whole.nodes, ...frame.nodes };
      whole.nodeCount += frame.nodeCount;
      whole.interactiveCount += frame.interactiveCount;
      whole.truncated ||= frame.truncated;
    }
    return whole;
  };
  return fill(page);
}

/** Every control on the page and in its frames as they are now, for a step that names its target. */
export async function lookUpControls(control: QuietBrowserControl): Promise<ReadPage["nodes"]> {
  const options = { interactive: true, maxNodes: Number.MAX_SAFE_INTEGER };
  const scope = { refs: "named" } as const;
  const unwritten = (raw: RawSnapshotResult): ReadPage => ({ ...raw, lines: raw.lines.map(() => "") });
  return (await withFrames(control, unwritten(await control.walk(options, scope)), options, scope, unwritten))
    .nodes;
}

const DEFAULT_LENGTHS: Lengths = { text: 3_000, address: 200 };

/** A page somebody was given, whole or as what had changed since the one before. */
interface Given {
  readonly snapshotId: number;
  readonly documentId?: number;
  readonly lines: readonly string[];
}

/**
 * The numbers of the snapshots of a page, and what the caller was given last by each kind of look. Only that can be
 * the base of a difference, and only while the document is still the same.
 */
export class SnapshotTracker {
  #latest = 0;
  readonly #given = new Map<string, { readonly last: Given; readonly asked?: Given }>();

  get latestSnapshotId(): number {
    return this.#latest;
  }
  nextSnapshotId(): number {
    return ++this.#latest;
  }
  resetBaselines(): void {
    this.#given.clear();
  }

  /**
   * `isAttached`: the page comes along with something else, such as the receipt of an action. A caller may not have
   * looked at it, so a later look builds on it only when it asks for a difference.
   */
  finalize(
    raw: ReadPage,
    targetId: string,
    { budgetTokens, diff: wantsDiff, resetDiff, search, contextLines, ...options }: LookOptions,
    snapshotId: number,
    snapshotMs: number,
    capturedAtMs: number,
    isAttached = false,
  ): PageSnapshot {
    const query = options.query?.trim().toLowerCase() ?? "";
    const found = query ? projectSnapshotQuery(raw, query) : raw;
    const wanted = options.interactive ? interactiveTree(found) : found;
    const searchMatch =
      search === undefined ? undefined : scanSnapshot(wanted.lines, search, { contextLines, budgetTokens });
    const matches = searchMatch?.matchText.split("\n");
    const view = matches ? { lines: matches, nodes: nodesOn(matches, wanted.nodes) } : wanted;
    const { maxNodes = SNAPSHOT_NODES, maxTextLength, includeText, interactive = false } = options;
    const lengths = maxTextLength
      ? { text: maxTextLength, address: Math.max(maxTextLength, DEFAULT_LENGTHS.address) }
      : DEFAULT_LENGTHS;
    const short = view.lines.map((line) => shorten(line, lengths));
    if (short.some((line, i) => line !== view.lines[i]))
      short.push(
        "  ... (+N characters: so much was cut there. To read it, search for it or raise maxTextLength)",
      );
    // Before the difference is taken, so that it is one to what the caller has seen.
    const { lines, nodes, kept } = trimTree(short, view.nodes, budgetTokens);
    const isCut = raw.truncated || searchMatch?.truncated || kept < short.length;
    const kind = JSON.stringify([
      targetId,
      maxNodes,
      maxTextLength,
      includeText ?? !interactive,
      interactive,
      query,
      budgetTokens,
    ]);
    const before = this.#given.get(kind);
    const base = isAttached || wantsDiff ? before?.last : before?.asked;
    const isUnseen = search !== undefined || (resetDiff && wantsDiff === false);
    const now = { snapshotId, documentId: raw.documentId, lines };
    if (!isUnseen) this.#given.set(kind, { last: now, asked: isAttached ? before?.asked : now });

    const whole = lines.join("\n");
    const diff =
      base && base.documentId === raw.documentId && wantsDiff !== false && !resetDiff && !isUnseen
        ? snapshotDiff(base.lines, lines, snapshotId, base.snapshotId)
        : undefined;
    const isShorter = diff !== undefined && diff.length < whole.length;
    const tree = isShorter ? diff : whole;
    const estimatedTokens = estimateTokens(tree);
    return attachSnapshotHelpers(
      defined({
        snapshotId,
        url: raw.url,
        title: raw.title,
        tree,
        nodes,
        nodeCount: raw.nodeCount,
        interactiveCount: raw.interactiveCount,
        diffMode: isShorter ? "diff" : "full",
        estimatedTokens,
        savedTokens: Math.max(0, estimateTokens(raw.lines.join("\n")) - estimatedTokens),
        webMcpTools: raw.webMcpTools ?? [],
        snapshotMs,
        capturedAtMs,
        truncated: isCut || undefined,
        searchMatch,
      }),
    );
  }
}

/** Walks the page and its frames. `isReadOnly` leaves the refs that actions resolve against alone. */
export async function captureSnapshot(
  control: QuietBrowserControl,
  { signal: _, ...asked }: LookOptions,
  tracker: SnapshotTracker,
  {
    isReadOnly = control.capability === "read",
    taken,
    isAttached,
    redact = (raw) => raw,
  }: {
    isReadOnly?: boolean;
    /** A walk that came along with something else, stamped with the tracker's next id. */
    taken?: { readonly raw: RawSnapshotResult; readonly ms: number };
    isAttached?: boolean;
    /** Takes secrets out, while everything is still as the page had it. */
    redact?: (raw: RawSnapshotResult) => RawSnapshotResult;
  } = {},
): Promise<PageSnapshot> {
  const options = withLimits(asked);
  if (options.budgetTokens !== undefined) assertSnapshotBudget(options.budgetTokens);
  const start = performance.now();
  const capturedAtMs = Date.now();
  const snapshotId = tracker.nextSnapshotId();
  const scope: RefScope = isReadOnly ? { refs: "read_only" } : { refs: "owner", snapshotId };
  const write = (raw: RawSnapshotResult, maxNodes = options.maxNodes): ReadPage => {
    const page = redact(raw);
    return { ...page, lines: page.lines.map((line) => writeLine(line, page.nodes, maxNodes)) };
  };
  const top = write(taken?.raw ?? (await control.walk(toWalk(asked), scope)));
  const raw = await withFrames(control, top, options, scope, write);
  const ms = Math.max(1, Math.round(taken?.ms ?? performance.now() - start));
  return tracker.finalize(raw, control.sessionId, options, snapshotId, ms, capturedAtMs, isAttached);
}

/** Where a snapshot came from, in numbers. */
export function describeSource({ url, nodes }: PageSnapshot): SnapshotProvenanceSummary {
  const list = Object.values(nodes);
  return {
    origin: URL.parse(url)?.origin ?? "",
    frameCount: new Set(list.flatMap(({ framePath }) => framePath?.join("/") || [])).size,
    linkCount: list.filter((node) => node.href).length,
    refCount: list.length,
  };
}
