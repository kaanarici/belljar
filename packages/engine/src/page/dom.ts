// SPDX-License-Identifier: Apache-2.0
// Runs in the page. All that its other modules may use: ways to read a page that its scripts cannot bend, and the snapshot.

export type { RawSnapshotResult, RefScope, SnapshotRequest } from "../snapshot-result.ts";
export { attempt } from "./attempt.ts";
export { type LayoutState, layoutState, watchLayout } from "./layout.ts";
export { isInteractive, nameOf, roleOf } from "./names.ts";
export {
  attr,
  bodyOf,
  childNodesOf,
  childrenOf,
  clean,
  fieldValueOf,
  frameDocOf,
  frameOriginOf,
  hasAttr,
  hostOf,
  idOf,
  isChecked,
  isConnected,
  isDisabled,
  isShadowRoot,
  isStrictlyVisible,
  nodeValueOf,
  ownerDocOf,
  parentNodeOf,
  parentOf,
  pristine,
  rectOf,
  rootElementOf,
  rootOf,
  shadowOf,
  shownTextOf,
  tagOf,
  textOf,
} from "./pristine.ts";
export { markOf, refStateOf, refTableOf, type SnapshotRect } from "./refs.ts";
export { isRepeatingCard, isRow, rowContainerOf, rowTextNodesOf } from "./rows.ts";
export { snapshot } from "./snapshot.ts";
export {
  type Entry,
  type Probed,
  probeTarget,
  resolveAll,
  resolvePinned,
  textIncludes,
  type ViewportRect,
  viewportRectOf,
} from "./targets.ts";
