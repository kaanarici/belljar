// SPDX-License-Identifier: Apache-2.0
// Runs in the page. The tables from which `@eN` leads back to an element.

import type { RefScope } from "../snapshot-result.ts";
import { attempt } from "./attempt.ts";
import type { FormScope } from "./forms.ts";
import { pristine } from "./pristine.ts";

export interface SnapshotRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}
/** Everything by which an element is known again. */
export interface RefRecord {
  el: Element;
  frameChain: readonly Element[];
  readonly role: string;
  readonly name: string;
  readonly nameMax: number;
  readonly baseSig: string;
  readonly nth: number;
  readonly signature: string;
  formScope: FormScope | null;
  readonly compatScopeKey: string;
  readonly rowContext: string;
  readonly rowSig: string;
  rect: SnapshotRect | null;
  expectedCount: number;
  expectedRowSigCount: number;
  expectedCompatibleCount: number;
}
export interface RefState {
  readonly snapshotId: number;
  readonly url: string;
  readonly refs: Map<string, RefRecord>;
  readonly sigCounts: Map<string, number>;
}
/** What an element carries, under a symbol the page cannot see: the ref it was given last. */
export interface RefMark {
  readonly snapshotId: number;
  readonly ref: string;
  readonly signature: string;
}

export interface RefTable {
  readonly key: "__belljarSnapshotState" | "__belljarReadOnlySnapshotState" | "__belljarNamedState";
  readonly nextRefKey: "__belljarNextRefId" | "__belljarReadOnlyNextRefId" | "__belljarNextNamedId";
  readonly refSymbol: symbol;
}
export function refTableOf(scope?: RefScope["refs"]): RefTable {
  if (scope === "named")
    return {
      key: "__belljarNamedState",
      nextRefKey: "__belljarNextNamedId",
      refSymbol: pristine.namedRefSymbol,
    };
  if (scope === "read_only")
    return {
      key: "__belljarReadOnlySnapshotState",
      nextRefKey: "__belljarReadOnlyNextRefId",
      refSymbol: pristine.readOnlyRefSymbol,
    };
  return {
    key: "__belljarSnapshotState",
    nextRefKey: "__belljarNextRefId",
    refSymbol: pristine.refSymbol,
  };
}
/** What Belljar keeps in its world of this document. */
type RefWorld = Partial<Record<RefTable["key"], RefState> & Record<RefTable["nextRefKey"], number>>;
const world: typeof globalThis & RefWorld = globalThis;
export const refStateOf = ({ key }: RefTable): RefState | undefined => world[key];
export function keepRefState({ key }: RefTable, state: RefState): void {
  world[key] = state;
}
/** Numbers go on from one snapshot to the next, so that no ref ever means two elements. */
export const lastRefOf = ({ nextRefKey }: RefTable): number => {
  const last = world[nextRefKey];
  return typeof last === "number" && Number.isFinite(last) ? last : 0;
};
export function keepLastRef({ nextRefKey }: RefTable, last: number): void {
  world[nextRefKey] = last;
}

type Marked = Element & Partial<Record<symbol, RefMark>>;
export const markOf = (el: Element, symbol: symbol): RefMark | undefined => (el as Marked)[symbol];
export function mark(el: Element, symbol: symbol, given: RefMark): void {
  // If the page has frozen it, it has no ref that outlives this snapshot's table.
  attempt(() => {
    (el as Marked)[symbol] = given;
  });
}
