// SPDX-License-Identifier: Apache-2.0
// Runs in the page. What one read of the page knows, for all the parts of it.

import type { SnapshotNode, WebMcpToolDescriptor } from "@belljar/contracts";
import type { CrossOriginFramePlaceholder, SnapshotRequest } from "../snapshot-result.ts";
import type { FormIndexCache } from "./forms.ts";
import type { LayoutState } from "./layout.ts";
import type { RefRecord, RefTable } from "./refs.ts";
import type { RowCache, ShapeCache } from "./rows.ts";

type Writable<T> = { -readonly [K in keyof T]: T[K] };

/** A control in a line, still open: what is inside of it is read after it. */
export interface Control {
  readonly ref: string;
  words?: string;
  address?: string;
}
/** A line while the page is read. It ends as one of the `PageLine`s, or as several. */
export interface Line {
  readonly depth: number;
  readonly head?: string;
  readonly name?: string;
  readonly url?: string;
  parts?: readonly (string | Control)[];
  readonly control?: Control;
  readonly unread?: number;
  /** Stands for nodes that were not read. */
  readonly left?: Node[];
  /** Stands for an element that is off the screen, to be read when what is on it has been. */
  readonly later?: Parameters<Walk["visit"]>;
  /** What it became. */
  lines?: readonly Line[];
}
/** Where a table cell begins. */
export const CELL = Symbol("cell");
export type Part = string | Control | typeof CELL;

/** The document that a node is in, seen from the one that is read. */
export interface Place {
  readonly framePath: string[];
  readonly frameChain: readonly Element[];
  readonly offsetX: number;
  readonly offsetY: number;
}

export interface Walk {
  // Asked for
  readonly maxNodes: number;
  readonly maxText: number;
  readonly hasText: boolean;
  readonly hasHeadings: boolean;

  // The line that is being read
  lines: Line[];
  run: Part[];
  runDepth: number;
  head: string;
  /** Above 0, blocks do not end the line: headings, code samples and short table rows are read as one piece. */
  solid: number;
  isCode: boolean;
  isGridRow: boolean;
  /** Above 0, the text is that of a label that its field says. */
  silent: number;

  // The order things are read in
  visited: number;
  isCut: boolean;
  isScreenFirst: boolean;
  /** Each open popup, and whether it is being read right now. */
  readonly popups: Map<Node, "" | "now">;
  onTop: Line[];

  // What was found
  readonly table: RefTable;
  readonly snapshotId: number;
  readonly refs: Map<string, RefRecord>;
  readonly usedRefs: Set<string>;
  nextRefId: number;
  interactiveCount: number;
  readonly nodes: Record<string, Writable<SnapshotNode>>;
  readonly frames: (Omit<CrossOriginFramePlaceholder, "line"> & { readonly line: Line })[];
  readonly tools: WebMcpToolDescriptor[];
  readonly toolNames: Set<string>;

  // Counted and remembered
  readonly sigCounts: Map<string, number>;
  readonly rowSigCounts: Map<string, number>;
  readonly compatScopeCounts: Map<string, number>;
  readonly rows: RowCache;
  readonly shapes: ShapeCache;
  readonly forms: FormIndexCache;
  readonly layout: LayoutState;
  readonly addressOf: (link: Element, written: string) => string;

  /** Reads an element. `hiddenAbove`: one around it in this document is hidden or aria-hidden. */
  readonly visit: (el: Element, depth: number, place: Place, hiddenAbove: boolean, tag?: string) => void;
}

export function startWalk(
  { options }: SnapshotRequest,
  known: Pick<Walk, "table" | "snapshotId" | "nextRefId" | "layout" | "addressOf" | "visit">,
): Walk {
  const { maxNodes, maxTextLength = 120, interactive, includeText = !interactive } = options;
  return {
    ...known,
    maxNodes,
    maxText: maxTextLength,
    hasText: includeText,
    hasHeadings: !interactive,
    lines: [],
    run: [],
    runDepth: 0,
    head: "text",
    solid: 0,
    isCode: false,
    isGridRow: false,
    silent: 0,
    visited: 0,
    isCut: false,
    isScreenFirst: false,
    popups: new Map(),
    onTop: [],
    refs: new Map(),
    usedRefs: new Set(),
    interactiveCount: 0,
    nodes: {},
    frames: [],
    tools: [],
    toolNames: new Set(),
    sigCounts: new Map(),
    rowSigCounts: new Map(),
    compatScopeCounts: new Map(),
    rows: new Map(),
    shapes: new WeakMap(),
    forms: new WeakMap(),
  };
}

/** Counts one more line or control. False once there are as many as were asked for. */
export function take(walk: Walk): boolean {
  if (walk.visited < walk.maxNodes) walk.visited++;
  else walk.isCut = true;
  return !walk.isCut;
}
/** One more under this key. Returns how many there were. */
export function count(counts: Map<string, number>, key: string): number {
  const before = counts.get(key) || 0;
  counts.set(key, before + 1);
  return before;
}
