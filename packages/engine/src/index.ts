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
  buildPersonaUserAgent,
  ChromeArgRejectedError,
  type ChromeBinaryInfo,
  type ChromeScreenInfoOptions,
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
  applyChildTargetIdentity,
  applyCoherentIdentity,
  buildCoherentIdentity,
  type CoherentIdentity,
  extractFullBrowserVersion,
  generateChromeBrandList,
  installWorkerIdentityAutoAttach,
} from "./identity.ts";
export { CDP_MODIFIER_SHIFT, resolveKeyDescriptor } from "./keyboard.ts";
export {
  ENGINE_STEALTH_GAP_MAP,
  type EngineStealthGapEntry,
  GEO_PROFILES,
  type GeoProfileSpec,
  inferGeoFromUpstreamProxy,
  normalizeGeoCode,
  type ProxyGeoHint,
  type ResolvePersonaContext,
  resolvePersona,
} from "./persona.ts";
export { LocalLeaseProvider, type LocalLeaseProviderOptions } from "./pool.ts";
export {
  clearProxyGeoProbeCache,
  type ProbeUpstreamProxyGeoOptions,
  probeUpstreamProxyGeo,
} from "./proxy-geo.ts";
