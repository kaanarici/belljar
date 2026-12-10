// SPDX-License-Identifier: Apache-2.0
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { resolve4 } from "node:dns/promises";
import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import { isProcessAlive } from "@belljar/engine";
import { DnsPolicyProxy, type DnsResolver } from "./dns-policy-proxy.ts";
import { assertPort, netnsExec } from "./netns-nft.ts";
import type {
  NetnsCommandInvocation,
  NetnsSubnetAllocation,
  NetnsSystemAdapter,
  NetnsTeardownStepFailure,
  NetnsTunnelHandle,
  NetnsUnderlayPeer,
  NetnsUpstreamExitConfig,
} from "./netns-types.ts";

type DirectNatExit = Extract<NetnsUpstreamExitConfig, { mode: "direct_nat" }>;
type WireGuardExit = Extract<NetnsUpstreamExitConfig, { mode: "wireguard" }>;
type Socks5TunnelExit = Extract<NetnsUpstreamExitConfig, { mode: "socks5_tunnel" }>;

/** An upstream exit whose underlay peer was validated and resolved before any kernel state was touched. */
export type PreparedUpstreamExit =
  | { readonly mode: "direct_nat"; readonly exit: DirectNatExit; readonly underlayPeer?: undefined }
  | {
      readonly mode: "wireguard";
      readonly exit: WireGuardExit;
      readonly underlayPeer: NetnsUnderlayPeer;
      /** Config piped to `wg setconf`, with a hostname `Endpoint` rewritten to the resolved IP. */
      readonly wgConfig: string;
    }
  | {
      readonly mode: "socks5_tunnel";
      readonly exit: Socks5TunnelExit;
      readonly underlayPeer: NetnsUnderlayPeer;
    };

/** Upstream-exit resources that need explicit teardown (the netns delete does not remove them). */
export interface UpstreamExitCustody {
  tempConfigPath?: string;
  tunnelHandle?: NetnsTunnelHandle;
}

/** Parses `[Peer] Endpoint = <host>:<port>` from a WireGuard configuration file. */
export function parseWireGuardEndpoint(configContents: string): { host: string; port: number } | null {
  let inPeerSection = false;
  for (const rawLine of configContents.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;
    if (line.startsWith("[") && line.endsWith("]")) {
      inPeerSection = line.toLowerCase() === "[peer]";
      continue;
    }
    if (!inPeerSection) continue;
    const eqIdx = line.indexOf("=");
    if (eqIdx === -1) continue;
    const key = line.slice(0, eqIdx).trim().toLowerCase();
    if (key !== "endpoint") continue;
    const val = line.slice(eqIdx + 1).trim();
    if (!val) continue;

    let host: string;
    let portStr: string;
    if (val.startsWith("[")) {
      const closeBracket = val.indexOf("]");
      if (closeBracket === -1 || val[closeBracket + 1] !== ":") return null;
      host = val.slice(1, closeBracket);
      portStr = val.slice(closeBracket + 2);
    } else {
      const lastColon = val.lastIndexOf(":");
      if (lastColon === -1) return null;
      host = val.slice(0, lastColon);
      portStr = val.slice(lastColon + 1);
    }
    const port = Number.parseInt(portStr, 10);
    if (!host || !/^\d+$/.test(portStr) || !Number.isInteger(port) || port <= 0 || port > 65535) {
      return null;
    }
    return { host, port };
  }
  return null;
}

function rewriteWireGuardEndpoint(configContents: string, resolvedIp: string, port: number): string {
  let inPeerSection = false;
  let replaced = false;
  return configContents
    .split(/\r?\n/)
    .map((rawLine) => {
      const stripped = rawLine.replace(/#.*$/, "").trim();
      if (stripped.startsWith("[") && stripped.endsWith("]")) {
        inPeerSection = stripped.toLowerCase() === "[peer]";
        return rawLine;
      }
      if (inPeerSection && !replaced && /^\s*Endpoint\s*=/i.test(rawLine)) {
        replaced = true;
        return `Endpoint = ${resolvedIp}:${port}`;
      }
      return rawLine;
    })
    .join("\n");
}

async function resolveUnderlayIpv4(host: string, resolver?: DnsResolver): Promise<string> {
  const trimmed = host.trim();
  const family = net.isIP(trimmed);
  if (family === 4) return trimmed;
  if (family === 6) {
    throw new Error(`Underlay peer "${trimmed}" is IPv6; netns_tap veth underlay requires an IPv4 endpoint`);
  }
  if (resolver) {
    const res = await resolver(trimmed, "A");
    const first = res.ips.find((ip) => net.isIP(ip) === 4);
    if (!first) {
      throw new Error(`Unable to resolve IPv4 underlay address for "${trimmed}"`);
    }
    return first;
  }
  const ips = await resolve4(trimmed);
  const first = ips.find((ip) => net.isIP(ip) === 4);
  if (!first) {
    throw new Error(`Unable to resolve IPv4 underlay address for "${trimmed}"`);
  }
  return first;
}

export async function prepareUpstreamExit(
  exit: NetnsUpstreamExitConfig,
  adapter: NetnsSystemAdapter,
  resolver?: DnsResolver,
): Promise<PreparedUpstreamExit> {
  if (exit.mode === "direct_nat") return { mode: exit.mode, exit };
  if (exit.mode === "socks5_tunnel") {
    const port = assertPort(exit.proxyPort, "socks5_tunnel proxyPort");
    const ip = await resolveUnderlayIpv4(exit.proxyHost, resolver);
    return { mode: exit.mode, exit, underlayPeer: { ip, port, protocol: "tcp_udp" } };
  }
  const readFn = adapter.readFile ?? ((p: string) => readFileSync(p, "utf8"));
  const rawWgConfig = readFn(exit.configFilePath);
  const parsedEndpoint = parseWireGuardEndpoint(rawWgConfig);
  const endpointHost = exit.endpointHost ?? parsedEndpoint?.host;
  const endpointPort = exit.endpointPort ?? parsedEndpoint?.port;
  if (!endpointHost || endpointPort === undefined) {
    throw new Error(
      "WireGuard mode requires a [Peer] Endpoint = <host>:<port> in configFilePath (or explicit endpointHost/endpointPort) for constrained underlay routing",
    );
  }
  const port = assertPort(endpointPort, "wireguard endpoint port");
  const ip = await resolveUnderlayIpv4(endpointHost, resolver);
  return {
    mode: exit.mode,
    exit,
    underlayPeer: { ip, port, protocol: "udp" },
    wgConfig:
      parsedEndpoint && net.isIP(parsedEndpoint.host) === 0
        ? rewriteWireGuardEndpoint(rawWgConfig, ip, port)
        : rawWgConfig,
  };
}

function assertSocksCredentials(exit: Socks5TunnelExit): void {
  for (const [label, value] of [
    ["username", exit.username],
    ["password", exit.password],
  ] as const) {
    if (value !== undefined && /[\r\n\0]/.test(value)) {
      throw new Error(`socks5_tunnel ${label} must not contain CR, LF, or NUL characters`);
    }
  }
}

/** `proxyIp` is a resolved IPv4 and `proxyPort` was validated by `prepareUpstreamExit`. */
function buildHevSocks5TunnelConfig(
  tunName: string,
  mtu: number,
  exit: Socks5TunnelExit,
  proxyIp: string,
): string {
  assertSocksCredentials(exit);
  const quote = (value: string) => `'${value.replace(/'/g, "''")}'`;
  return [
    "tunnel:",
    `  name: ${tunName}`,
    `  mtu: ${mtu}`,
    "  multi-queue: false",
    "socks5:",
    `  port: ${exit.proxyPort}`,
    `  address: '${proxyIp}'`,
    `  udp: '${exit.udpMode ?? "udp"}'`,
    ...(exit.username !== undefined ? [`  username: ${quote(exit.username)}`] : []),
    ...(exit.password !== undefined ? [`  password: ${quote(exit.password)}`] : []),
    "",
  ].join("\n");
}

function buildTun2ProxyConfig(tunName: string, mtu: number, exit: Socks5TunnelExit, proxyIp: string): string {
  assertSocksCredentials(exit);
  const creds =
    exit.username !== undefined
      ? `${encodeURIComponent(exit.username)}:${encodeURIComponent(exit.password ?? "")}@`
      : "";
  return JSON.stringify(
    { tun: tunName, mtu, proxy: `socks5://${creds}${proxyIp}:${exit.proxyPort}`, udp: true },
    null,
    2,
  );
}

/**
 * Routes the netns default route through the upstream exit. WireGuard and SOCKS5 get a constrained /32
 * underlay route ONLY for the resolved peer via the host veth. Secrets never appear in argv: the WireGuard
 * config is piped via stdin, SOCKS5 credentials go to a `0600` temp file recorded in `custody` before writing.
 */
export async function configureUpstreamExit(
  adapter: NetnsSystemAdapter,
  subnet: NetnsSubnetAllocation,
  upstream: PreparedUpstreamExit,
  tempDir: string,
  custody: UpstreamExitCustody,
): Promise<void> {
  const ns = (args: readonly string[], stdin?: string) => netnsExec(adapter, subnet.netnsName, args, stdin);
  if (upstream.mode === "direct_nat") {
    await ns(["ip", "route", "replace", "default", "via", subnet.transitHostIp, "dev", subnet.vethNetnsName]);
    return;
  }
  const routePeer = () =>
    ns([
      "ip",
      "route",
      "replace",
      `${upstream.underlayPeer.ip}/32`,
      "via",
      subnet.transitHostIp,
      "dev",
      subnet.vethNetnsName,
    ]);

  if (upstream.mode === "wireguard") {
    const wg = subnet.wgInterfaceName;
    const wgMtu = Math.max(576, Math.min(9000, Math.floor(upstream.exit.mtu ?? subnet.mtu)));
    await routePeer();
    await ns(["ip", "link", "add", "dev", wg, "type", "wireguard"]);
    await ns(["wg", "setconf", wg, "/dev/stdin"], upstream.wgConfig);
    await ns(["ip", "addr", "add", upstream.exit.interfaceAddress ?? "10.66.0.2/32", "dev", wg]);
    await ns(["ip", "link", "set", "dev", wg, "mtu", String(wgMtu), "up"]);
    await ns(["ip", "route", "replace", "default", "dev", wg]);
    return;
  }

  const { exit } = upstream;
  const tun = subnet.tunInterfaceName;
  const impl = exit.implementation ?? "hev-socks5-tunnel";
  const hev = impl === "hev-socks5-tunnel";
  mkdirSync(tempDir, { recursive: true, mode: 0o700 });
  const cfgPath = join(
    tempDir,
    `${subnet.netnsName}-${process.pid}-${randomBytes(6).toString("hex")}.${hev ? "yml" : "json"}`,
  );
  const content = hev
    ? buildHevSocks5TunnelConfig(tun, subnet.mtu, exit, upstream.underlayPeer.ip)
    : buildTun2ProxyConfig(tun, subnet.mtu, exit, upstream.underlayPeer.ip);
  // Record the path BEFORE writing so partial setup failures ALWAYS zero-wipe and unlink it.
  custody.tempConfigPath = cfgPath;
  writeFileSync(cfgPath, content, { mode: 0o600 });
  chmodSync(cfgPath, 0o600);

  await routePeer();
  await ns(["ip", "tuntap", "add", "dev", tun, "mode", "tun"]);
  await ns(["ip", "addr", "add", exit.tunAddress ?? "198.18.0.1/30", "dev", tun]);
  await ns(["ip", "link", "set", "dev", tun, "mtu", String(subnet.mtu), "up"]);
  if (!adapter.spawnTunnel) {
    throw new Error("NetnsSystemAdapter.spawnTunnel is required for socks5_tunnel mode");
  }
  custody.tunnelHandle = await adapter.spawnTunnel({
    command: exit.binaryPath ?? impl,
    args: hev ? [cfgPath] : ["--config", cfgPath],
    netnsName: subnet.netnsName,
  });
  await ns(["ip", "route", "replace", "default", "dev", tun]);
}

/** Kills the tunnel (confirming exit) and zero-wipes its config; failed steps stay in `custody` for retry. */
export async function releaseUpstreamExit(
  custody: UpstreamExitCustody,
  failures: NetnsTeardownStepFailure[],
): Promise<void> {
  const tunnel = custody.tunnelHandle;
  if (tunnel) {
    try {
      const res = await tunnel.kill();
      const exitedOk =
        (res && typeof res === "object" && "exited" in res ? res.exited !== false : true) &&
        !(tunnel.isAlive?.() ?? false);
      if (!exitedOk) {
        throw new Error(`Tunnel process (pid=${tunnel.pid ?? "unknown"}) did not confirm exit`);
      }
      custody.tunnelHandle = undefined;
    } catch (error) {
      failures.push({ step: "tunnel_kill", error });
    }
  }
  if (custody.tempConfigPath) {
    try {
      wipeAndUnlinkFile(custody.tempConfigPath);
      custody.tempConfigPath = undefined;
    } catch (error) {
      failures.push({ step: "temp_config_wipe", error });
    }
  }
}

/**
 * Overwrites a temporary secret file with zeros and unlinks it.
 * Never swallows errors so teardown custody can retain the slot and retry on failure.
 */
function wipeAndUnlinkFile(filePath: string): void {
  if (!existsSync(filePath)) return;
  let wipeErr: unknown;
  try {
    const len = Math.max(64, readFileSync(filePath).length);
    writeFileSync(filePath, Buffer.alloc(len, 0), { mode: 0o600 });
  } catch (err) {
    wipeErr = err;
  }
  try {
    unlinkSync(filePath);
  } catch (err) {
    if (existsSync(filePath)) {
      throw err;
    }
  }
  if (existsSync(filePath)) {
    throw new Error(`Temp secret file still exists after unlink: ${filePath}`);
  }
  if (wipeErr) {
    throw wipeErr;
  }
}
export function createDefaultSystemAdapter(): NetnsSystemAdapter {
  return {
    exec(invocation: NetnsCommandInvocation): Promise<{ stdout: string; stderr: string }> {
      return new Promise((resolvePromise, rejectPromise) => {
        const child = spawn(invocation.command, [...invocation.args], {
          stdio: [invocation.stdin !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
          detached: false,
        });
        const outChunks: Buffer[] = [];
        const errChunks: Buffer[] = [];
        child.stdout?.on("data", (c: Buffer) => outChunks.push(c));
        child.stderr?.on("data", (c: Buffer) => errChunks.push(c));
        child.once("error", (err) => rejectPromise(err));
        child.once("close", (code) => {
          const stdout = Buffer.concat(outChunks).toString("utf8");
          const stderr = Buffer.concat(errChunks).toString("utf8");
          if (code !== 0) {
            rejectPromise(
              new Error(
                `${invocation.command} ${invocation.args.join(" ")} failed (exit=${code}): ${stderr.trim()}`,
              ),
            );
            return;
          }
          resolvePromise({ stdout, stderr });
        });
        if (invocation.stdin !== undefined && child.stdin) {
          child.stdin.on("error", () => {});
          child.stdin.write(invocation.stdin);
          child.stdin.end();
        }
      });
    },
    async spawnTunnel(invocation): Promise<NetnsTunnelHandle> {
      const child: ChildProcess = spawn(
        "ip",
        ["netns", "exec", invocation.netnsName, invocation.command, ...invocation.args],
        {
          stdio: ["ignore", "ignore", "ignore"],
          detached: false,
        },
      );
      const pid = child.pid ?? -1;
      let exited = false;
      const exitPromise = new Promise<void>((resolvePromise) => {
        child.once("exit", () => {
          exited = true;
          resolvePromise();
        });
        child.once("error", () => {
          exited = true;
          resolvePromise();
        });
      });
      return {
        pid,
        isAlive: () => !exited && (pid <= 0 || isProcessAlive(pid)),
        async kill() {
          if (!exited) {
            try {
              child.kill("SIGTERM");
            } catch {
              // ignore
            }
            let termTimer: ReturnType<typeof setTimeout> | undefined;
            await Promise.race([
              exitPromise,
              new Promise<void>((r) => {
                termTimer = setTimeout(r, 500);
                termTimer.unref?.();
              }),
            ]);
            if (termTimer !== undefined) clearTimeout(termTimer);
            if (!exited) {
              try {
                child.kill("SIGKILL");
              } catch {
                // ignore
              }
              let killTimer: ReturnType<typeof setTimeout> | undefined;
              await Promise.race([
                exitPromise,
                new Promise<void>((r) => {
                  killTimer = setTimeout(r, 500);
                  killTimer.unref?.();
                }),
              ]);
              if (killTimer !== undefined) clearTimeout(killTimer);
            }
          }
          const confirmed = exited || (pid > 0 && !isProcessAlive(pid));
          if (!confirmed) {
            throw new Error(`Tunnel process (pid=${pid}) did not confirm exit after SIGKILL`);
          }
          return { exited: true };
        },
      };
    },
    async startDnsProxy(options) {
      return DnsPolicyProxy.start(options);
    },
    readFile(path: string): string {
      return readFileSync(path, "utf8");
    },
  };
}
