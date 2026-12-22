// SPDX-License-Identifier: Apache-2.0
export {
  ActionCache,
  type ActionCacheDriftPolicy,
  type ActionCacheEntry,
  type ActionCacheKey,
  type ActionCacheOptions,
  type AgentDriver,
  type AgentHandoffCheck,
  type AgentRunHandle,
  type AgentRunner,
  type AgentRunnerOptions,
  type AgentRunOptions,
  type AgentRunResult,
  type AgentRunStatus,
  type AgentStepRecord,
  type AgentTranscriptEntry,
  type AgentTurnResult,
  buildJudgeMessages,
  cacheKeyFromUrl,
  createAgentRunner,
  createModelJudge,
  DEFAULT_AGENT_MAX_STEPS,
  formatActionCacheKey,
  type JudgeDecision,
  type JudgeFn,
  type JudgeInput,
  type JudgeModelTrace,
  type JudgeVerdict,
  MAX_AGENT_MAX_STEPS,
  normalizeCacheInstruction,
  parseJudgeVerdict,
  redactActReceipt,
  validateJudgeVerdict,
} from "./agent/index.ts";
export { replayApiEndpoint, toWebMcpTools } from "./api-exporter.ts";
export {
  type BudgetCancellation,
  BudgetExceededError,
  BudgetKeyConflictError,
  BudgetLedgerError,
  type BudgetLedgerErrorCode,
  type BudgetLimitKind,
  type BudgetReservation,
  type BudgetReservationStatus,
  type BudgetSettlement,
  type BudgetSnapshot,
  calculateMicroUsd,
  MICRO_USD_PER_USD,
  type ModelPricing,
  modelPricingFromUsd,
  parseUsdToMicroUsd,
  type ReserveBudgetInput,
  type SettleBudgetInput,
  SpendingCapLedger,
  type SpendingCapOptions,
  usdToMicroUsd,
} from "./budget/index.ts";
export { type RuntimeCatalogContext, runtimeCatalogHandlers } from "./catalog-handlers.ts";
export { type ChallengeRunnerOps, runChallengeHandler } from "./challenge-runner.ts";
export {
  ActionRefusalError,
  createPointerState,
  type KeystrokeTiming,
  type MousePathPoint,
  type MouseTargetBox,
  type PointerState,
  planKeystrokeTiming,
  planMousePath,
  planScrollTicks,
  type ResolvedHumanizeConfig,
  resolveHumanizeConfig,
  type ScrollTick,
  sampleTargetPoint,
} from "./executor.ts";
export {
  BUILT_IN_BLOCK_LISTS,
  BUILTIN_NAVIGATION_POLICIES,
  createDefaultNavigationPolicyRegistry,
  DEFAULT_FETCH_MAX_BYTES,
  DEFAULT_FETCH_MAX_REDIRECTS,
  DEFAULT_FETCH_TIMEOUT_MS,
  decodeHtmlEntities,
  type ExtractedHtmlDocument,
  evaluateNavigationPolicy,
  extractHtmlDocument,
  type FetchDnsLookup,
  type FetchErrorMeta,
  type FetchOutputFormat,
  type FetchPageOptions,
  type FetchPageResult,
  FetchPolicyError,
  type FetchPolicyErrorCode,
  type FetchProfileAuth,
  fetchPage,
  hostMatchesDomain,
  htmlToMarkdown,
  htmlToText,
  MAX_FETCH_MAX_BYTES,
  NAVIGATION_BLOCK_CATEGORIES,
  type NavigationBlockCategory,
  type NavigationPolicy,
  type NavigationPolicyDecision,
  NavigationPolicyRegistry,
  type ResolvedNavigationPolicy,
  resolveNavigationPolicy,
  selectCookiesForRequest,
} from "./fetch/index.ts";
export {
  type ExecuteGraduatedReadOptions,
  executeGraduatedRead,
  type GraduatedReadAuthBinding,
  type GraduatedReadExecutionResult,
  type GraduatedReadPlan,
  type GraduatedReadPolicy,
  type GraduatedReadPredicate,
  type GraduatedReadQualificationResult,
  GraduatedReadRegistry,
  type GraduatedReadRegistryStats,
  type GraduatedReadStep,
  type GraduatedReadStepResult,
  type QualifyGraduatedReadOptions,
  qualifyGraduatedRead,
  verifyGraduatedReadPlanDigest,
} from "./graduated-read.ts";
export { buildGraduatedReadCookieHeader, normalizeGraduatedReadAuth } from "./graduated-read-cookies.ts";
export { HandoffController } from "./handoff.ts";
export { type LiveViewToken, LiveViewTokenStore } from "./live-tokens.ts";
export {
  createLiveViewNonce,
  createLiveViewServer,
  LiveViewerLimitError,
  type LiveViewServer,
  liveViewPageHeaders,
  renderLiveViewPage,
} from "./live-view.ts";
export {
  ArtifactProfileStorage,
  type AsyncProfileStorage,
  deleteProfileAsync,
  getProfileMetadataAsync,
  loadProfileAsync,
  type ProfileRecordCodec,
  revokeProfileAsync,
  type StoredProfileEnvelope,
  saveProfileAsync,
} from "./profile-artifact-storage.ts";
export {
  FileProfileStorage,
  MemoryProfileStorage,
  onDisk,
  ProfileAuthError,
  ProfileRefusedError,
  type ProfileStorage,
  ProfileStoreError,
  type ProfileStoreErrorReason,
  ProfileVersionConflictError,
  writeThrough,
} from "./profile-storage.ts";
export {
  asyncFileStorage,
  EncryptedProfileStore,
  type EncryptedProfileStoreOptions,
  generateProfileMasterKey,
  type LoadedProfile,
  type LoadProfileParams,
  normalizeAllowedOrigins,
  type SaveProfileParams,
} from "./profiles.ts";
export {
  generateReceiptSigningKeyPair,
  ReceiptCleanCertificationError,
  signEvidenceReceipt,
  signPreparedReceiptEvidence,
  verifyReceipt,
} from "./receipts.ts";
export {
  concatList,
  type EncodeRecordingVideoInput,
  encodeRecordingVideo,
  RECORDING_EXPORT_ERROR_CODES,
  RecordingExportError,
  type RecordingExportErrorCode,
} from "./recording-export.ts";
export { sweepStaleRecordingDirs } from "./recording-temp.ts";
export { refusedActReceipt, refusedBatchReceipt } from "./refusals.ts";
export { executeSandboxedScript } from "./script.ts";
export {
  isOnePasswordRef,
  loadSecretManifest,
  ONEPASSWORD_DEFAULT_TIMEOUT_MS,
  type ResolveOnePasswordOptions,
  type ResolveSecretEntriesOptions,
  resolveOnePasswordRef,
  resolveSecretEntries,
  type SecretManifestEntry,
} from "./secret-loader.ts";
export {
  createOpenAICompatibleModel,
  type ModelCompletionResult,
  type ModelMessage,
  type ModelPort,
  type ModelUsage,
  modelFromEnv,
  type OpenAICompatibleModelOptions,
  SemanticError,
  type SemanticErrorCode,
} from "./semantic/model.ts";
export type { PlannedStep, SecretAuthorization, SemanticPage } from "./semantic/plan.ts";
export { checkExtractSchema, type ExtractSchema, validateExtracted } from "./semantic/schema.ts";
export {
  createSemanticSession,
  replaySteps,
  type SemanticActOptions,
  type SemanticActResult,
  type SemanticBudgetOptions,
  type SemanticDriver,
  type SemanticMetrics,
  type SemanticSession,
  type SemanticSessionOptions,
  type SemanticTranscriptEntry,
} from "./semantic/session.ts";
export { RuntimeSession, type RuntimeSessionOptions } from "./session.ts";
export type { IssueReceiptOptions } from "./session-resources.ts";
export type { FinishedTrace, SessionTraceHandle, SessionTraceOptions } from "./session-tracing.ts";
export {
  formatSnapshotTree,
  type SnapshotSearchOptions,
  type SnapshotSearchResult,
  scanSnapshot,
  searchSnapshot,
} from "./snapshot.ts";
export {
  applySnapshotTokenBudget,
  assertSnapshotBudget,
  type BudgetedSnapshotOptions,
  type SnapshotBudgetReport,
} from "./snapshot-budget.ts";
export { lineDiffOps } from "./snapshot-diff.ts";
export { type TraceHttpInput, TraceRecorder, type TraceRecorderOptions } from "./trace.ts";
export { compileTrace } from "./trace-compiler.ts";
export {
  type JsonValue,
  normalizeTraceStep,
  type SignedTrace,
  scrubTraceUrl,
  TRACE_FILE_EXTENSION,
  TRACE_FORMAT,
  TRACE_HTTP_BODY_LIMIT,
  type TraceActionEntry,
  type TraceActionStep,
  type TraceEntry,
  type TraceHeader,
  type TraceHttpEntry,
  type TraceSignature,
  type TraceSnapshotEntry,
  type TraceTargetDescriptor,
  type TraceVerificationCode,
  TraceVerificationError,
  type VerifiedTrace,
} from "./trace-format.ts";
export {
  createHermeticReplayer,
  type HermeticReplayer,
  HermeticReplayMissError,
  parseAndVerifyTrace,
  type ReplayActionResult,
} from "./trace-reader.ts";
export {
  unifiedLineDiff,
  type WatchEvent,
  type WatchOptions,
  type WatchSnapshotSource,
  watchSession,
} from "./watch.ts";
export { SessionWatchJournal, type WatchJournalSource } from "./watch-journal.ts";
export {
  type CompiledStep,
  type CompiledStepResult,
  type CompiledWorkflow,
  type CompiledWorkflowDrift,
  CompiledWorkflowDriftError,
  type CompiledWorkflowResult,
  type CompiledWorkflowSession,
  type CompileTraceOptions,
  type DriftDecision,
  diffJsonShape,
  type ExpectedActionRequest,
  inferJsonShape,
  type JsonShapeDescriptor,
  type RunCompiledWorkflowOptions,
  TraceCompileError,
  type TraceCompileErrorCode,
} from "./workflow-model.ts";
export { runCompiledWorkflow } from "./workflow-replay.ts";
