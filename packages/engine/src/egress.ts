// SPDX-License-Identifier: Apache-2.0
export { HostEgressBroker } from "./egress/broker.ts";
export { MAX_RECEIPTS_PER_LEASE } from "./egress/broker-state.ts";
export {
  isLoopbackIp,
  isPrivateOrReservedIp,
  parseIpv4Octets,
  parseIpv6Bytes,
} from "./egress/ip.ts";
export { parseUpstreamProxyPool } from "./egress/proxy-config.ts";
export {
  type DomainBlockSummary,
  type RecordDomainBlockOptions,
  type SelectedProxyExit,
  type SelectProxyExitOptions,
  type UpstreamProxyExitHealth,
  UpstreamProxyPool,
  type UpstreamProxyPoolOptions,
} from "./egress/proxy-pool.ts";
export { BoundedRing } from "./egress/ring.ts";
export {
  decodeBase32,
  generateTotp,
  type OutboundRequest,
  SECRET_SCAN_BODY_LIMIT,
  SecretVault,
  TOTP_PERIOD_MS,
} from "./egress/secret-tripwire.ts";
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
