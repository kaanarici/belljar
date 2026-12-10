// SPDX-License-Identifier: Apache-2.0
export {
  diffOracleCaptures,
  formatOracleMarkdown,
  hasStrictFailures,
  type OracleComparison,
} from "./diff.ts";
export { captureGoldenRealChrome, type GoldenMode } from "./golden.ts";
export { type InPageSignals, type OracleCapture, startOracleServer } from "./server.ts";
export { runOracleSuite } from "./suite.ts";
