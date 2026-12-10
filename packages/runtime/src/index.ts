// SPDX-License-Identifier: Apache-2.0
export { replayApiEndpoint, toWebMcpTools } from "./api-exporter.ts";
export { ActionRefusalError } from "./executor.ts";
export { HandoffController } from "./handoff.ts";
export {
  createLiveViewNonce,
  createLiveViewServer,
  LiveViewerLimitError,
  type LiveViewServer,
  type LiveViewToken,
  LiveViewTokenStore,
  liveViewPageHeaders,
  renderLiveViewPage,
} from "./live-view.ts";
export {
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
  signEvidenceReceipt,
  signPreparedReceiptEvidence,
  verifyReceipt,
} from "./receipts.ts";
export { executeSandboxedScript } from "./script.ts";
export {
  type IssueReceiptOptions,
  RuntimeSession,
  type RuntimeSessionOptions,
  type SessionTraceHandle,
  type SessionTraceOptions,
} from "./session.ts";
export {
  applySnapshotTokenBudget,
  assertSnapshotBudget,
  type BudgetedSnapshotOptions,
  formatSnapshotTree,
  lineDiffOps,
  type SnapshotBudgetReport,
  type SnapshotSearchOptions,
  type SnapshotSearchResult,
  scanSnapshot,
  searchSnapshot,
} from "./snapshot.ts";
export {
  createHermeticReplayer,
  type HermeticReplayer,
  HermeticReplayMissError,
  type JsonValue,
  normalizeTraceStep,
  parseAndVerifyTrace,
  type ReplayActionResult,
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
  type TraceHttpInput,
  TraceRecorder,
  type TraceRecorderOptions,
  type TraceSignature,
  type TraceSnapshotEntry,
  type TraceTargetDescriptor,
  type TraceVerificationCode,
  TraceVerificationError,
  type VerifiedTrace,
} from "./trace.ts";
export {
  type CompiledStep,
  type CompiledStepResult,
  type CompiledWorkflow,
  type CompiledWorkflowDrift,
  CompiledWorkflowDriftError,
  type CompiledWorkflowResult,
  type CompiledWorkflowSession,
  type CompileTraceOptions,
  compileTrace,
  type DriftDecision,
  diffJsonShape,
  type ExpectedActionRequest,
  inferJsonShape,
  type JsonShapeDescriptor,
  type RunCompiledWorkflowOptions,
  runCompiledWorkflow,
  TraceCompileError,
  type TraceCompileErrorCode,
} from "./trace-compiler.ts";
export {
  unifiedLineDiff,
  type WatchEvent,
  type WatchOptions,
  type WatchSnapshotSource,
  watchSession,
} from "./watch.ts";
