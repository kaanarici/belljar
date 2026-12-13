import { buildHostUnderlayNftablesRuleset, buildNetnsNftablesRuleset } from "./netns-nft.ts";
import type { NetnsSubnetAllocation, NetnsTapConfig } from "./netns-types.ts";
import type { PreparedUpstreamExit } from "./netns-upstream.ts";

export function tapRules(
  subnet: NetnsSubnetAllocation,
  upstream: PreparedUpstreamExit,
  cfg: NetnsTapConfig,
  dnsPort: number,
  startSealed: boolean,
) {
  const upstreamInterface =
    upstream.mode === "direct_nat"
      ? subnet.vethNetnsName
      : upstream.mode === "wireguard"
        ? subnet.wgInterfaceName
        : subnet.tunInterfaceName;

  return {
    nftablesRuleset: buildNetnsNftablesRuleset({
      slot: subnet.slot,
      tableName: subnet.nftTableName,
      tapName: subnet.tapName,
      gatewayIp: subnet.gatewayIp,
      guestIp: subnet.guestIp,
      transitHostIp: subnet.transitHostIp,
      vethNetnsName: subnet.vethNetnsName,
      dnsPort,
      upstreamInterface,
      enableMasquerade: upstream.mode === "direct_nat",
      startSealed,
      ...(cfg.setTimeoutSeconds !== undefined ? { setTimeoutSeconds: cfg.setTimeoutSeconds } : {}),
    }),
    hostNftablesRuleset: buildHostUnderlayNftablesRuleset({
      slot: subnet.slot,
      tableName: subnet.hostNftTableName,
      vethHostName: subnet.vethHostName,
      transitHostIp: subnet.transitHostIp,
      transitNetnsIp: subnet.transitNetnsIp,
      dnsPort,
      mode: upstream.mode,
      ...(upstream.mode === "direct_nat" && upstream.exit.hostOutInterface
        ? { hostOutInterface: upstream.exit.hostOutInterface }
        : {}),
      ...(upstream.underlayPeer ? { underlayPeer: upstream.underlayPeer } : {}),
    }),
  };
}
