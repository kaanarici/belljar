export { executeAction, executeBatch, executeBatchCore } from "./executor/batch.ts";
export {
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
} from "./executor/humanize.ts";
export {
  computeActionPayloadHash,
  IdempotencyLedger,
  type IdempotencyLedgerEntry,
} from "./executor/idempotency.ts";
export { isTransportBreakError } from "./executor/step.ts";
export {
  ActionRefusalError,
  type ExecutorContext,
} from "./executor/target.ts";
