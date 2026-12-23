// SPDX-License-Identifier: Apache-2.0

export {
  CdpConnectionClosedError,
  CdpProtocolError,
  type CdpTransport,
  createPipeTransport,
  QuietCdpClient,
  withPatience,
} from "./cdp.ts";
export { assertSafeChromeExtraArgs, ChromeArgRejectedError } from "./chrome-args-policy.ts";
export {
  type ChromeBinaryInfo,
  ChromeBinaryProbeError,
  DEFAULT_CHROME_VERSION_TIMEOUT_MS,
  inspectChromeBinary,
} from "./chrome-binary.ts";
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
  type StoredSecret,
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
export {
  CDP_MODIFIER_SHIFT,
  type HeldKey,
  heldKeys,
  readChord,
  resolveKeyDescriptor,
} from "./keyboard.ts";
export { BrowserLease, type LeaseSpec } from "./lease.ts";
export { LocalLeaseProvider, type LocalLeaseProviderOptions } from "./local-provider.ts";
export {
  buildPersonaUserAgent,
  buildScreenInfoArg,
  GEO_PROFILES,
  inferGeoFromUpstreamProxy,
  normalizeGeoCode,
  resolvePersona,
} from "./persona.ts";
export {
  inspectProcessGroup,
  isProcessGroupAlive,
  type ProcessGroupMember,
  signalProcessGroup,
} from "./process-group.ts";
