// SPDX-License-Identifier: Apache-2.0
// `@belljar/contracts/stealth`: sticky profile fingerprints, custom engine slot descriptors, and ChallengeSolver types.
export {
  type ChallengeEvent,
  type ChallengeLifecycleStage,
  type ChallengeLiveViewOptions,
  type ChallengeSolveContext,
  type ChallengeSolveResult,
  type ChallengeSolver,
  DEFAULT_CHALLENGE_TIMEOUT_MS,
  type HandleChallengeOptions,
  type HandleChallengeOutcome,
  type HandleChallengeResult,
  MAX_CHALLENGE_TIMEOUT_MS,
  MIN_CHALLENGE_TIMEOUT_MS,
  redactChallengeUrl,
} from "./challenge.ts";
export {
  buildStickyProfileFingerprint,
  ENGINE_LABEL_RE,
  type EngineSlotConfig,
  type EngineSlotInfo,
  isValidEngineLabel,
  resolveStickyProfileOptions,
  type StickyProfileFingerprint,
  validateStickyProfileFingerprint,
} from "./sticky-fingerprint.ts";
