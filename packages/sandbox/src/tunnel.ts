// SPDX-License-Identifier: Apache-2.0
// Sends all a machine asks for through somebody else's server: with WireGuard, or a SOCKS5 proxy.
import { readFileSync } from "node:fs";
import net from "node:net";
import type { DnsResolver } from "./dns.ts";

export type UpstreamExit =
  | { readonly mode: "direct_nat" }
  | {
      readonly mode: "wireguard";
      /** What `wg setconf` reads. Its peer has to have an `Endpoint`. */
      readonly configFilePath: string;
      /** The address this end has inside the tunnel (default: `10.66.0.2/32`). */
      readonly interfaceAddress?: string;
    }
  | {
      readonly mode: "socks5_tunnel";
      readonly implementation?: "hev-socks5-tunnel" | "tun2proxy";
      readonly binaryPath?: string;
      readonly proxyHost: string;
      readonly proxyPort: number;
      readonly username?: string;
      readonly password?: string;
    };

/** The one address outside that a machine with a tunnel may reach by itself. */
export interface TunnelServer {
  readonly ip: string;
  readonly port: number;
  readonly isUdpOnly: boolean;
}

export interface Tunnel {
  readonly server: TunnelServer;
  readonly device: "wireguard" | "tun";
  readonly address: string;
  /** Carries the keys. */
  readonly config: string;
  /** The program that carries the packets, which reads the configuration from a file. WireGuard is in the kernel. */
  readonly program?: readonly string[];
}

const ENDPOINT = /^\s*Endpoint\s*=\s*(\S+):(\d+)\s*(?:#.*)?$/im;
const TUNNEL_ADDRESS = "198.18.0.1/30";
/** The first packets of QUIC have 1200 bytes and may not be split. */
export const MTU = 1280;

/** Before anything on the host is changed: finds the server, and writes down what the tunnel needs to know. */
export async function planTunnel(
  exit: UpstreamExit,
  name: string,
  resolver: DnsResolver,
): Promise<Tunnel | undefined> {
  if (exit.mode === "direct_nat") return undefined;
  const serverAt = async (
    host = "",
    rawPort: string | number = 0,
    isUdpOnly = false,
  ): Promise<TunnelServer> => {
    const port = Number(rawPort);
    const isName = /^[\w.-]+$/.test(host) && !net.isIPv4(host);
    const [found] = isName ? await resolver.resolve4(host) : [host].filter(net.isIPv4);
    if (!found || !(port > 0 && port < 65_536))
      throw new Error(`The tunnel's server needs an IPv4 address and a port, not "${host}:${rawPort}"`);
    return { ip: found, port, isUdpOnly };
  };
  if (exit.mode === "wireguard") {
    const given = readFileSync(exit.configFilePath, "utf8");
    const [, host, port] = ENDPOINT.exec(given) ?? [];
    const server = await serverAt(host, port, true);
    // Inside, no name can be looked up.
    const config = given.replace(ENDPOINT, `Endpoint = ${server.ip}:${server.port}`);
    return { server, device: "wireguard", address: exit.interfaceAddress ?? "10.66.0.2/32", config };
  }
  const { proxyHost, proxyPort, username, password, implementation = "hev-socks5-tunnel" } = exit;
  const server = await serverAt(proxyHost, proxyPort);
  const { binaryPath = implementation } = exit;
  const common = { server, device: "tun", address: TUNNEL_ADDRESS } as const;
  if (implementation === "tun2proxy") {
    const user =
      username === undefined
        ? ""
        : `${[username, password].map((part) => encodeURIComponent(part ?? "")).join(":")}@`;
    const proxy = `socks5://${user}${server.ip}:${server.port}`;
    const config = JSON.stringify({ tun: name, mtu: MTU, proxy, udp: true });
    return { ...common, config, program: [binaryPath, "--config"] };
  }
  // YAML reads JSON, which cannot be broken out of.
  const socks5 = { port: server.port, address: server.ip, udp: "udp", username, password };
  const config = JSON.stringify({ tunnel: { name, mtu: MTU, "multi-queue": false }, socks5 }, null, 2);
  return { ...common, config, program: [binaryPath] };
}
