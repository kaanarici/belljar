// SPDX-License-Identifier: Apache-2.0

export { buildAcceptLanguages, launchChrome } from "./chrome.ts";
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
export { type AnswerOf, type ArgsOf, type OpOf, type PageModule, placeOf } from "./page-code.ts";
export type { PageRequest } from "./request-log.ts";
export {
  type Screencast,
  type ScreencastFrame,
  type ScreencastWatcher,
  TooManyWatchersError,
} from "./screencast.ts";
export { createSessionDir, sessionDirOwner, sweepOrphanedSessionDirsOnce } from "./session-dirs.ts";
export type {
  CrossOriginFramePlaceholder,
  PageControl,
  PageLine,
  RawSnapshotResult,
  RefProbeResult,
  RefScope,
  SnapshotRequest,
} from "./snapshot-result.ts";
export { DOM, PAGE_FACTS, PAGE_READS } from "./worlds.ts";
export {
  AUTOMATION,
  type IntervalSummary,
  type WriteInterval,
  type Writer,
  WriterGate,
  type WriterKind,
  type WriterTicket,
} from "./writer-gate.ts";
