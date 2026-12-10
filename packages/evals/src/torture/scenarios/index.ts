// SPDX-License-Identifier: Apache-2.0
import type { TortureScenario } from "../context.ts";
import { shadowDomScenario } from "./01-shadow-dom.ts";
import { nestedIframeScenario } from "./02-nested-iframe.ts";
import { virtualScrollScenario } from "./03-virtual-scroll.ts";
import { reactFormScenario } from "./04-react-form.ts";
import { graduatedDeterminismScenario } from "./05-graduated-determinism.ts";
import { downloadsScenario } from "./06-downloads.ts";
import { multiTenantSecurityScenario } from "./07-multi-tenant-security.ts";
import { screencastRecordingScenario } from "./08-screencast-recording.ts";
import { signedReceiptsScenario } from "./09-signed-receipts.ts";
import { scopedTokensFirecrackerScenario } from "./10-scoped-tokens-firecracker.ts";
import { cdpBridgeScenario } from "./11-cdp-bridge.ts";
import { encryptedProfilesLiveViewScenario } from "./12-encrypted-profiles-live-view.ts";
import { visibleHandoffScenario } from "./13-visible-handoff.ts";
import { rerenderReceiptsScenario } from "./14-rerender-receipts.ts";
import { diffOcclusionScenario } from "./15-diff-occlusion.ts";
import { webMcpYieldScenario } from "./16-webmcp-yield.ts";

export const TIER1_SCENARIOS: readonly TortureScenario[] = [
  shadowDomScenario,
  nestedIframeScenario,
  virtualScrollScenario,
  reactFormScenario,
  graduatedDeterminismScenario,
  downloadsScenario,
  multiTenantSecurityScenario,
  screencastRecordingScenario,
  signedReceiptsScenario,
  scopedTokensFirecrackerScenario,
  cdpBridgeScenario,
  encryptedProfilesLiveViewScenario,
  visibleHandoffScenario,
  rerenderReceiptsScenario,
  diffOcclusionScenario,
  webMcpYieldScenario,
];
