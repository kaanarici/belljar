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
import {
  assertSnapshotBudget,
  cutNotice,
  estimateTokens,
  LEAST_TOKENS,
  trimTree,
} from "./snapshot-budget.ts";
import { snapshotDiff } from "./snapshot-diff.ts";
import { interactiveTree, projectSnapshotQuery, REF_SLOT } from "./snapshot-tree.ts";

/** `@fKeN` -> frame `K` and its in-frame ref `@eN`. */
export function parseFrameRef(ref: string): { frameIndex: number; ref: string } | undefined {
  const [, frame, inner] = /^@f(\d+)(e\d+)$/.exec(ref) ?? [];
  return frame ? { frameIndex: Number(frame), ref: `@${inner}` } : undefined;
}

const LEAST_NODES_IN_FRAME = 50;
const MAX_FRAME_NESTING = 3;
/** So close must a frame be to its `<iframe>` to be taken for the one in it. */
const SAME_PLACE_PX = 4;

type Limited = SnapshotOptions & { readonly maxNodes: number };
/** Whoever asks for something is told about the whole page, and so the answer gets a limit instead. */
export function withLimits(options: SnapshotOptions): Limited {
  const isAsking = Boolean(options.query?.trim());
  const { maxNodes, budgetTokens = isAsking && maxNodes === undefined ? MAX_SEARCH_TOKENS : undefined } =
    options;
  return { ...options, maxNodes: maxNodes ?? (isAsking ? MAX_SNAPSHOT_NODES : SNAPSHOT_NODES), budgetTokens };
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
  frame: RawSnapshotResult,
  index: number,
  { depth, content, framePath }: CrossOriginFramePlaceholder,
): RawSnapshotResult {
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
    lines: lines.map((line) => pad + line.replace(REF_SLOT, (_, role, ref) => role + named(ref))),
    nodes: Object.fromEntries(nodes),
  };
}

/** Puts what is in frames of other sites where the page only says that there is one. Never fails for a frame. */
async function withFrames(
  control: QuietBrowserControl,
  page: RawSnapshotResult,
  options: Limited,
  scope: RefScope,
): Promise<RawSnapshotResult> {
  if (!page.crossOriginFrames?.length) return page;
  const frames = (await control.targets.listFrames().catch(ignored("snapshot: frames"))) ?? [];
  const fill = async (doc: RawSnapshotResult, index?: number, level = 1): Promise<RawSnapshotResult> => {
    const { crossOriginFrames: places = [], ...whole } = doc;
    if (level > MAX_FRAME_NESTING) return doc;
    const children = frames.filter(({ parentFrameIndex }) => parentFrameIndex === index);
    const maxNodes = Math.max(LEAST_NODES_IN_FRAME, options.maxNodes - doc.nodeCount);
    const inner = new Map<number, RawSnapshotResult>();
    const read = async ([place, frameIndex]: [CrossOriginFramePlaceholder, number]) => {
      const frame = await control
        .walk({ ...options, maxNodes }, scope, frameIndex)
        .catch(ignored("snapshot: frame"));
      if (frame) inner.set(place.line, embed(await fill(frame, frameIndex, level + 1), frameIndex, place));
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
export async function lookUpControls(control: QuietBrowserControl): Promise<RawSnapshotResult["nodes"]> {
  const options = { interactive: true, maxNodes: Number.MAX_SAFE_INTEGER };
  const scope = { refs: "named" } as const;
  return (await withFrames(control, await control.walk(options, scope), options, scope)).nodes;
}

/** The numbers of the snapshots of a page, and what each kind of look saw last. */
export class SnapshotTracker {
  #latest = 0;
  readonly #seen = new Map<string, { readonly snapshotId: number; readonly lines: readonly string[] }>();

  get latestSnapshotId(): number {
    return this.#latest;
  }
  nextSnapshotId(): number {
    return ++this.#latest;
  }
  resetBaselines(): void {
    this.#seen.clear();
  }

  finalize(
    raw: RawSnapshotResult,
    targetId: string,
    { budgetTokens, diff: wantsDiff = true, resetDiff, ...options }: SnapshotOptions,
    snapshotId: number,
    snapshotMs: number,
    capturedAtMs: number,
  ): PageSnapshot {
    const query = options.query?.trim().toLowerCase() ?? "";
    const found = query ? projectSnapshotQuery(raw, query) : raw;
    const view = options.interactive ? interactiveTree(found) : found;
    const { maxNodes = SNAPSHOT_NODES, maxTextLength, includeText, interactive = false } = options;
    const notice = raw.truncated ? cutNotice(maxNodes) : "";
    // Before the difference is taken, so that it is one to what the caller has seen.
    const room = budgetTokens && Math.max(LEAST_TOKENS, budgetTokens - estimateTokens(notice));
    const { lines, nodes, kept } = trimTree(view.lines, view.nodes, room);
    const kind = JSON.stringify([
      targetId,
      maxNodes,
      maxTextLength ?? 120,
      includeText ?? !interactive,
      interactive,
      query,
      budgetTokens,
    ]);
    const before = this.#seen.get(kind);
    this.#seen.set(kind, { snapshotId, lines });

    const whole = lines.join("\n");
    const diff =
      before && wantsDiff && !resetDiff
        ? snapshotDiff(before.lines, lines, snapshotId, before.snapshotId)
        : undefined;
    const isShorter = diff !== undefined && diff.length < whole.length;
    const tree = [isShorter ? diff : whole, notice || []].flat().join("\n");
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
        truncated: notice || kept < view.lines.length ? true : undefined,
      }),
    );
  }
}

/** Walks the page and its frames. `isReadOnly` leaves the refs that actions resolve against alone. */
export async function captureSnapshot(
  control: QuietBrowserControl,
  { signal: _, ...wanted }: SnapshotOptions,
  tracker: SnapshotTracker,
  {
    isReadOnly = control.capability === "read",
    taken,
  }: {
    isReadOnly?: boolean;
    /** A walk that came along with something else, stamped with the tracker's next id. */
    taken?: { readonly raw: RawSnapshotResult; readonly ms: number };
  } = {},
): Promise<PageSnapshot> {
  const options = withLimits(wanted);
  if (options.budgetTokens !== undefined) assertSnapshotBudget(options.budgetTokens);
  const start = performance.now();
  const capturedAtMs = Date.now();
  const snapshotId = tracker.nextSnapshotId();
  const scope: RefScope = isReadOnly ? { refs: "read_only" } : { refs: "owner", snapshotId };
  const top = taken?.raw ?? (await control.walk(options, scope));
  const raw = await withFrames(control, top, options, scope);
  const ms = Math.max(1, Math.round(taken?.ms ?? performance.now() - start));
  return tracker.finalize(raw, control.sessionId, options, snapshotId, ms, capturedAtMs);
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
