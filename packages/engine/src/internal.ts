// SPDX-License-Identifier: Apache-2.0
export { buildAcceptLanguages } from "./chrome.ts";
export { computeFileSha256Streaming } from "./chrome-binary.ts";
export { buildScreenInfoArg } from "./chrome-identity-args.ts";
export { getGuardedControlBridge } from "./control.ts";
export {
  buildSnapshotExpression,
  type CrossOriginFramePlaceholder,
  ISOLATED_PRISTINE_DOM_HELPERS,
  type RawSnapshotResult,
  type RefProbeResult,
  type RefScope,
} from "./dom-snapshot.ts";
export { hostMatchesPattern, resolveAndValidateTarget } from "./egress/target-policy.ts";
export { sendHumanInput } from "./human-input.ts";
export {
  callIsolatedModule,
  DOM_LIB_HELPERS,
  DOM_LIB_SYMBOL_KEY,
  DOM_MODULE_SOURCE,
} from "./isolated-lib.ts";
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
export {
  buildDetectHandoffExpression,
  buildReadOnlyProbeExpression,
  READ_PORTABLE_INDEXEDDB_EXPR,
  READ_PORTABLE_STORAGE_EXPR,
  type ReadOnlyDomProbe,
} from "./read-only-probes.ts";
export {
  type Screencast,
  type ScreencastFrame,
  type ScreencastWatcher,
  TooManyWatchersError,
} from "./screencast.ts";
export { createSessionDir, sweepOrphanedSessionDirsOnce } from "./session-dirs.ts";
export {
  AUTOMATION,
  type IntervalSummary,
  type WriteInterval,
  type Writer,
  WriterGate,
  type WriterKind,
  type WriterTicket,
} from "./writer-gate.ts";
