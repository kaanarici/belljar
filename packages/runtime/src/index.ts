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
export {
  ActionRefusalError,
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
  createDefaultNavigationPolicyRegistry,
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
  MAX_FETCH_MAX_BYTES,
  NAVIGATION_BLOCK_CATEGORIES,
  type NavigationBlockCategory,
  type NavigationPolicy,
  type NavigationPolicyDecision,
  NavigationPolicyRegistry,
  type ResolvedNavigationPolicy,
  selectCookiesForRequest,
} from "./fetch/index.ts";
export {
  type ExecuteGraduatedReadOptions,
  executeGraduatedRead,
  type GraduatedReadQualificationResult,
  type QualifyGraduatedReadOptions,
  qualifyGraduatedRead,
} from "./graduated-read.ts";
export { HandoffController } from "./handoff.ts";
export {
  LiveServer,
  liveFrame,
  liveInput,
  livePage,
  liveStream,
} from "./live-view.ts";
export {
  type AsyncProfileStorage,
  assertLatest,
  EncryptedProfileStore,
  type EncryptedProfileStoreOptions,
  FileProfileStorage,
  generateProfileMasterKey,
  type LoadedProfile,
  type LoadProfileParams,
  MemoryProfileStorage,
  ProfileAuthError,
  type ProfileStorage,
  ProfileVersionConflictError,
  type SaveProfileParams,
} from "./profiles.ts";
export {
  generateReceiptSigningKeyPair,
  ReceiptCleanCertificationError,
  signPreparedReceiptEvidence,
  verifyReceipt,
} from "./receipts.ts";
export {
  concatList,
  RECORDING_EXPORT_ERROR_CODES,
  RecordingExportError,
  type RecordingExportErrorCode,
} from "./recording-export.ts";
export { refusedActReceipt, refusedBatchReceipt } from "./refusals.ts";
export { executeSandboxedScript } from "./script.ts";
export { loadSecretManifest, type SecretManifestEntry } from "./secret-loader.ts";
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
export { checkExtractSchema, type ExtractSchema } from "./semantic/schema.ts";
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
export { resolveSessionRender, type SessionRender } from "./session-render.ts";
export type { IssueReceiptOptions } from "./session-resources.ts";
export type { FinishedTrace, SessionTraceHandle, SessionTraceOptions } from "./session-tracing.ts";
export {
  type SnapshotSearchOptions,
  type SnapshotSearchResult,
  scanSnapshot,
} from "./snapshot.ts";
export {
  applySnapshotTokenBudget,
  type BudgetedSnapshotOptions,
  type SnapshotBudgetReport,
} from "./snapshot-budget.ts";
export { type TraceHttpInput, TraceRecorder, type TraceRecorderOptions } from "./trace.ts";
export { compileTrace } from "./trace-compiler.ts";
export {
  type JsonValue,
  type SignedTrace,
  scrubTraceUrl,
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
  type JsonShapeDescriptor,
  type RunCompiledWorkflowOptions,
  TraceCompileError,
  type TraceCompileErrorCode,
} from "./workflow-model.ts";
export { runCompiledWorkflow } from "./workflow-replay.ts";
