// SPDX-License-Identifier: Apache-2.0

export {
  CdpConnectionClosedError,
  CdpProtocolError,
  type CdpTransport,
  createPipeTransport,
  QuietCdpClient,
} from "./cdp.ts";
export { assertSafeChromeExtraArgs, ChromeArgRejectedError } from "./chrome-args-policy.ts";
export {
  type ChromeBinaryInfo,
  ChromeBinaryProbeError,
  DEFAULT_CHROME_VERSION_TIMEOUT_MS,
  inspectChromeBinary,
} from "./chrome-binary.ts";
export {
  buildChromeScreenInfoArg,
  buildCleanChromeUserAgent,
  buildPersonaUserAgent,
  type ChromeScreenInfoOptions,
} from "./chrome-identity-args.ts";
export { QuietBrowserControl } from "./control.ts";
export {
  Egress,
  type EgressOptions,
  type EgressReply,
  EgressStop,
  generateTotp,
  HostEgressBroker,
  isCredentialField,
  isCredentialHeader,
  type OutboundRequest,
  type PinnedProxyHostMap,
  parseTargetUrl,
  redactHeaders,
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
  applyIdentity,
  buildCoherentIdentity,
  type CoherentIdentity,
  extractFullBrowserVersion,
  generateChromeBrandList,
} from "./identity.ts";
export { CDP_MODIFIER_SHIFT, resolveKeyDescriptor } from "./keyboard.ts";
export { BrowserLease, type LeaseSpec } from "./lease.ts";
export { LocalLeaseProvider, type LocalLeaseProviderOptions } from "./local-provider.ts";
export {
  inferGeoFromUpstreamProxy,
  normalizeGeoCode,
  type ProxyGeoHint,
  type ResolvePersonaContext,
  resolvePersona,
} from "./persona.ts";
export { GEO_PROFILES, type GeoProfileSpec } from "./persona-catalog.ts";
export {
  inspectProcessGroup,
  isProcessAlive,
  isProcessGroupAlive,
  type ProcessGroupMember,
  signalProcessGroup,
} from "./process-group.ts";
