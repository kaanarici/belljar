// SPDX-License-Identifier: Apache-2.0
// What the page code and the rest of Belljar say to each other about a snapshot.
import type {
  ActionRefusalReason,
  SnapshotNode,
  SnapshotOptions,
  WebMcpToolDescriptor,
} from "@belljar/contracts";

/**
 * Which `@eN` ref table a snapshot writes and a resolver reads. Owner, observer and handoff share
 * one isolated world, so read-only snapshots keep their own table, counter and element symbol and
 * can never rebind the owner's refs. An owner `snapshotId` stamps a snapshot or pins a resolution. Steps that name
 * their target look it up in a table of their own, `named`, whose refs are written `@n1`.
 */
export type RefScope = { refs: "owner"; snapshotId?: number } | { refs: "read_only" | "named" };

export type RefRefusalReason = Extract<
  ActionRefusalReason,
  "stale_snapshot" | "ambiguous_ref" | "node_detached" | "target_not_found"
>;

/** Result of a read-only probe that may resolve `@eN` refs: stale or ambiguous refs fail closed. */
export type RefProbeResult<T> =
  | { ok: true; value: T }
  | { ok: false; reason: RefRefusalReason; detail: string };

/** A link, button or field in a line. The rest of it is in the `nodes` of the snapshot. */
export interface PageControl {
  readonly ref: string;
  /** What to write in place of its name, when that is written below it. */
  readonly words?: string;
  /** Its `href` as a whole address, but without the site of the page. Left out when it is the same. */
  readonly address?: string;
}

/** Page text is as the page has it: whoever writes the line keeps it from looking like anything else. */
export interface PageLine {
  readonly depth: number;
  /** `h2`, `form`, `popup dialog`: what the line is, when it is not just text. Never page text. */
  readonly head?: string;
  readonly name?: string;
  /** Of the page, or of the frame, that this is the first line of. */
  readonly url?: string;
  /** What is on the line, in reading order. */
  readonly parts?: readonly (string | PageControl)[];
  /** A line for one control. */
  readonly control?: PageControl;
  /** So many characters of the text stayed in the page. */
  readonly unread?: number;
  /** Here is where the page was cut, and what comes there. */
  readonly cut?: { readonly headings: readonly string[]; readonly hasMore: boolean; readonly words: string };
}

export interface RawSnapshotResult {
  url: string;
  title: string;
  lines: PageLine[];
  /** The walk stopped at the node limit, and `cut` lines say where. */
  truncated?: boolean;
  /** The same for every walk of one document, and for no other document. */
  documentId: number;
  nodes: Record<string, SnapshotNode>;
  nodeCount: number;
  interactiveCount: number;
  webMcpTools?: WebMcpToolDescriptor[];
  /** Cross-origin `<iframe>` placeholders (`[cross-origin]` lines) a caller may fill from the frame's own target. */
  crossOriginFrames?: CrossOriginFramePlaceholder[];
}

export interface CrossOriginFramePlaceholder {
  /** Index of the `[cross-origin]` line in `lines`. */
  line: number;
  /** Tree depth of the frame's content (one below the `iframe[...]` line). */
  depth: number;
  /** `<iframe>` border box in this document's viewport coordinates. */
  rect: { x: number; y: number; width: number; height: number };
  /** Origin of the frame's content box (where its viewport starts) in the same coordinates. */
  content: { x: number; y: number };
  framePath: string[];
}

export interface SnapshotRequest {
  readonly options: { readonly maxNodes: number } & Pick<
    SnapshotOptions,
    "maxTextLength" | "includeText" | "interactive"
  >;
  readonly scope: RefScope;
}
