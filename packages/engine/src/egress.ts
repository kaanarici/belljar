// SPDX-License-Identifier: Apache-2.0
export {
  HostEgressBroker,
  type HostEgressBrokerOptions,
  MAX_RECEIPTS_PER_LEASE,
} from "./egress/broker.ts";
export {
  isLoopbackIp,
  isPrivateOrReservedIp,
  parseIpv4Octets,
  parseIpv6Bytes,
} from "./egress/ip.ts";
export {
  type DomainBlockSummary,
  type ParsedUpstreamProxyEntry,
  type ParseUpstreamProxyPoolOptions,
  parseUpstreamProxyPool,
  type RecordDomainBlockOptions,
  type SelectedProxyExit,
  type SelectProxyExitOptions,
  type UpstreamProxyExitHealth,
  UpstreamProxyPool,
  type UpstreamProxyPoolOptions,
} from "./egress/proxy-pool.ts";
export { BoundedRing } from "./egress/ring.ts";
export { type OutboundRequest, SECRET_SCAN_BODY_LIMIT, SecretVault } from "./egress/secret-tripwire.ts";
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
