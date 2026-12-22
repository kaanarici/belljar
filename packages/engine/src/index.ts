// SPDX-License-Identifier: Apache-2.0

export type { LocalLeaseProviderOptions } from "./browser-slots.ts";
export {
  CdpConnectionClosedError,
  CdpProtocolError,
  type CdpTransport,
  createPipeTransport,
  QuietCdpClient,
} from "./cdp.ts";
export {
  assertSafeChromeExtraArgs,
  ChromeArgRejectedError,
  inspectProcessGroup,
  isProcessAlive,
  isProcessGroupAlive,
  type ProcessGroupMember,
  signalProcessGroup,
} from "./chrome.ts";
export {
  type ChromeBinaryInfo,
  ChromeBinaryProbeError,
  type ChromeBinaryProbeReason,
  DEFAULT_CHROME_VERSION_TIMEOUT_MS,
  type InspectChromeBinaryOptions,
  inspectChromeBinary,
  inspectChromeBinaryAsync,
} from "./chrome-binary.ts";
export {
  buildChromeScreenInfoArg,
  buildCleanChromeUserAgent,
  buildPersonaUserAgent,
  type ChromeScreenInfoOptions,
} from "./chrome-identity-args.ts";
export { QuietBrowserControl } from "./control.ts";
export type {
  PinnedProxyAddress,
  PinnedProxyHostMap,
} from "./egress/proxy-config.ts";
export { matchesProxyDomainPattern } from "./egress/proxy-routing.ts";
export {
  type DialSocks5Options,
  dialSocks5,
  type Socks5Connection,
  Socks5Error,
  type Socks5ErrorCode,
} from "./egress/socks5.ts";
export {
  generateTotp,
  HostEgressBroker,
  isCredentialHeader,
  type OutboundRequest,
  parseTargetUrl,
  redactUrl,
  SecretVault,
} from "./egress.ts";
export {
  packExtensionDir,
  readExtension,
  type StagedExtension,
  stageExtension,
} from "./extensions.ts";
export {
  applyCoherentIdentity,
  buildCoherentIdentity,
  type CoherentIdentity,
  extractFullBrowserVersion,
  generateChromeBrandList,
  installWorkerIdentityAutoAttach,
} from "./identity.ts";
export { CDP_MODIFIER_SHIFT, resolveKeyDescriptor } from "./keyboard.ts";
export {
  inferGeoFromUpstreamProxy,
  normalizeGeoCode,
  type ProxyGeoHint,
  type ResolvePersonaContext,
  resolvePersona,
} from "./persona.ts";
export { GEO_PROFILES, type GeoProfileSpec } from "./persona-catalog.ts";
export { LocalLeaseProvider } from "./pool.ts";
