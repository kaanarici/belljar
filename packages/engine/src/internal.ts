// SPDX-License-Identifier: Apache-2.0
export { percentile, runWarmPoolBenchmark } from "./bench.ts";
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
export { parseIpv4Octets, parseIpv6Bytes } from "./egress/ip.ts";
export { hostMatchesPattern, leavesSite, resolveAndValidateTarget } from "./egress/target-policy.ts";
export {
  dispatchHumanInput,
  type HumanInputDispatchOptions,
  type HumanInputDispatchResult,
} from "./human-input.ts";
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
export { bindLeaseUse, LeaseUse, leaseUse } from "./lease-use.ts";
export {
  buildDetectHandoffExpression,
  buildReadOnlyProbeExpression,
  READ_PORTABLE_INDEXEDDB_EXPR,
  READ_PORTABLE_STORAGE_EXPR,
  type ReadOnlyDomProbe,
} from "./read-only-probes.ts";
export {
  extractRequestToken,
  MAX_SCREENCAST_SUBSCRIBERS,
  type ScreencastFrame,
  type ScreencastFrameListener,
  ScreencastHub,
  type ScreencastSink,
  ScreencastSubscriberLimitError,
  SharedScreencast,
} from "./screencast-hub.ts";
export { createSessionDir, sweepOrphanedSessionDirsOnce } from "./session-dirs.ts";
export {
  type BoundedSseOptions,
  type BoundedSseSink,
  createBoundedHttpSseSink,
  createBoundedWebSseStream,
  encodeSharedSseFrame,
  type SharedSseFrame,
  wrapSinkWithEnd,
} from "./sse-sink.ts";
export {
  AUTOMATION,
  type IntervalSummary,
  type WriteInterval,
  type Writer,
  WriterGate,
  type WriterKind,
  type WriterTicket,
} from "./writer-gate.ts";
