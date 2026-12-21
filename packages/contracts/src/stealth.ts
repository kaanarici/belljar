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
  redactChallengeText,
  redactChallengeUrl,
  sanitizeChallengeSolverName,
} from "./challenge.ts";
export {
  buildStickyProfileFingerprint,
  ENGINE_DIGEST_RE,
  ENGINE_LABEL_RE,
  type EngineSlotConfig,
  type EngineSlotInfo,
  isValidEngineDigest,
  isValidEngineLabel,
  parseEngineMajor,
  resolveStickyProfileOptions,
  type StickyProfileFingerprint,
  validateStickyProfileFingerprint,
} from "./sticky-fingerprint.ts";
