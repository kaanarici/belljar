// SPDX-License-Identifier: Apache-2.0

export { ignored } from "./cdp.ts";
export { buildAcceptLanguages } from "./chrome.ts";
export { computeFileSha256Streaming } from "./chrome-binary.ts";
export { buildScreenInfoArg } from "./chrome-identity-args.ts";
export type {
  CrossOriginFramePlaceholder,
  RawSnapshotResult,
  RefProbeResult,
  RefScope,
} from "./dom-snapshot.ts";
export { Ring } from "./egress/ring.ts";
export { hostMatchesPattern, resolveAndValidateTarget } from "./egress/target-policy.ts";
export { sendHumanInput } from "./human-input.ts";
export {
  type AcquireWindow,
  capacityFromAdmission,
  type LeaseRecordBase,
  type LeaseRetirement,
  refuseAcquire,
  type SlotControlBinding,
  singleFlightTeardown,
} from "./lease-capacity.ts";
export { LeaseCustody } from "./lease-custody.ts";
export { PAGE_FACTS, PAGE_READS } from "./page-reads.ts";
export type { PageRequest } from "./request-log.ts";
export {
  type Screencast,
  type ScreencastFrame,
  type ScreencastWatcher,
  TooManyWatchersError,
} from "./screencast.ts";
export { createSessionDir, sweepOrphanedSessionDirsOnce } from "./session-dirs.ts";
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
