// SPDX-License-Identifier: Apache-2.0

export { buildAcceptLanguages, launchChrome } from "./chrome.ts";
export type {
  CrossOriginFramePlaceholder,
  RawSnapshotResult,
  RefProbeResult,
  RefScope,
} from "./dom-snapshot.ts";
export { Ring } from "./egress/ring.ts";
export {
  evaluateTargetPolicy,
  hostMatchesPattern,
  leavesSite,
  parseTargetUrl,
  resolveAndValidateTarget,
} from "./egress/target-policy.ts";
export { fileSha256 } from "./file-digest.ts";
export { BUTTONS, sendHumanInput } from "./human-input.ts";
export type { Bound, Machine } from "./lease.ts";
export { type Kind, LeaseProvider, type LeaseProviderOptions } from "./lease-provider.ts";
export { PAGE_FACTS, PAGE_READS } from "./page-reads.ts";
export type { PageRequest } from "./request-log.ts";
export {
  type Screencast,
  type ScreencastFrame,
  type ScreencastWatcher,
  TooManyWatchersError,
} from "./screencast.ts";
export { createSessionDir, sessionDirOwner, sweepOrphanedSessionDirsOnce } from "./session-dirs.ts";
export type { PageControl, PageLine } from "./snapshot-lines.ts";
export { DOM, type PageModule } from "./worlds.ts";
export {
  AUTOMATION,
  type IntervalSummary,
  type WriteInterval,
  type Writer,
  WriterGate,
  type WriterKind,
  type WriterTicket,
} from "./writer-gate.ts";
