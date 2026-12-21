// SPDX-License-Identifier: Apache-2.0
export { HostEgressBroker } from "./egress/broker.ts";
export { MAX_RECEIPTS_PER_LEASE } from "./egress/broker-state.ts";
export {
  isLoopbackIp,
  isPrivateOrReservedIp,
  parseIpv4Octets,
  parseIpv6Bytes,
} from "./egress/ip.ts";
export {
  type PinnedProxyAddress,
  type PinnedProxyHostMap,
  parseProxyRoutes,
  parseUpstreamProxyConfig,
  parseUpstreamProxyPool,
} from "./egress/proxy-config.ts";
export {
  type DomainBlockSummary,
  type RecordDomainBlockOptions,
  type SelectedProxyExit,
  type SelectProxyExitOptions,
  type UpstreamProxyExitHealth,
  UpstreamProxyPool,
  type UpstreamProxyPoolOptions,
} from "./egress/proxy-pool.ts";
export { matchesProxyDomainPattern, resolveProxyChainForHost } from "./egress/proxy-routing.ts";
export { BoundedRing } from "./egress/ring.ts";
export {
  decodeBase32,
  generateTotp,
  type OutboundRequest,
  SECRET_SCAN_BODY_LIMIT,
  SecretVault,
  TOTP_PERIOD_MS,
} from "./egress/secret-tripwire.ts";
export { dialSocks5, Socks5Error } from "./egress/socks5.ts";
export {
  type EgressDecision,
  evaluateTargetPolicy,
  hostMatchesPattern,
  type ParsedTarget,
  parseConnectAuthority,
  parseTargetUrl,
  redactHeaders,
  redactUrl,
  resolveAndValidateTarget,
} from "./egress/target-policy.ts";
