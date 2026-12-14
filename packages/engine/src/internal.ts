// SPDX-License-Identifier: Apache-2.0
export { percentile, runWarmPoolBenchmark } from "./bench.ts";
// `resolveStartupAcceptLanguages` stays only until sandbox imports `buildAcceptLanguages`.
export { buildAcceptLanguages, buildAcceptLanguages as resolveStartupAcceptLanguages } from "./chrome.ts";
export { buildScreenInfoArg, computeFileSha256Streaming } from "./chrome-binary.ts";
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
export { hostMatchesPattern, resolveAndValidateTarget } from "./egress/target-policy.ts";
export {
  dispatchHumanInput,
  type HumanInputDispatchOptions,
  type HumanInputDispatchResult,
} from "./human-input.ts";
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
  extractRequestToken,
  MAX_SCREENCAST_SUBSCRIBERS,
  type ScreencastFrame,
  type ScreencastFrameListener,
  ScreencastHub,
  ScreencastSubscriberLimitError,
  SharedScreencast,
} from "./screencast-hub.ts";
