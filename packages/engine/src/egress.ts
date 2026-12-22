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
} from "./egress/proxy-config.ts";
export { matchesProxyDomainPattern, resolveProxyChainForHost } from "./egress/proxy-routing.ts";
export { BoundedRing } from "./egress/ring.ts";
export {
  type OutboundRequest,
  SECRET_SCAN_BODY_LIMIT,
  SecretVault,
  scrubHeaderValues,
} from "./egress/secret-vault.ts";
export { dialSocks5, Socks5Error } from "./egress/socks5.ts";
export {
  type EgressDecision,
  evaluateTargetPolicy,
  hostMatchesPattern,
  isCredentialHeader,
  type ParsedTarget,
  parseConnectAuthority,
  parseTargetUrl,
  redactHeaders,
  redactUrl,
  resolveAndValidateTarget,
} from "./egress/target-policy.ts";
export { decodeBase32, generateTotp, TOTP_PERIOD_MS } from "./egress/totp.ts";
