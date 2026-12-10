// SPDX-License-Identifier: Apache-2.0
export { runWarmPoolBenchmark } from "./bench.ts";
export {
  CdpConnectionClosedError,
  CdpProtocolError,
  type CdpTransport,
  createPipeTransport,
  QuietCdpClient,
} from "./cdp.ts";
export {
  assertSafeChromeExtraArgs,
  buildChromeScreenInfoArg,
  buildCleanChromeUserAgent,
  ChromeArgRejectedError,
  type ChromeBinaryInfo,
  inspectChromeBinary,
  isProcessAlive,
} from "./chrome.ts";
export { QuietBrowserControl } from "./control.ts";
export {
  generateTotp,
  HostEgressBroker,
  isLoopbackIp,
  isPrivateOrReservedIp,
  type OutboundRequest,
  type ParsedUpstreamProxyEntry,
  parseTargetUrl,
  parseUpstreamProxyPool,
  redactUrl,
  SecretVault,
  type SelectedProxyExit,
  type UpstreamProxyExitHealth,
  UpstreamProxyPool,
} from "./egress.ts";
export {
  applyCoherentIdentity,
  buildCoherentIdentity,
  generateChromeBrandList,
  installWorkerIdentityAutoAttach,
} from "./identity.ts";
export { CDP_MODIFIER_SHIFT, resolveKeyDescriptor } from "./keyboard.ts";
export { LocalLeaseProvider, type LocalLeaseProviderOptions } from "./pool.ts";
