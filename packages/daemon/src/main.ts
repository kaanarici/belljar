#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { FirecrackerLeaseProviderOptions, SignedCohortManifest } from "@belljar/sandbox";
import { daemonUsage, type ParsedDaemonCliConfig, parseDaemonCliArgs } from "./daemon-options.ts";
import { type CreateDaemonOptions, startDaemon } from "./factory.ts";

export { daemonUsage, type ParsedDaemonCliConfig, parseDaemonCliArgs };

function loadFirecrackerProviderOptionsFromConfig(
  cfg: ParsedDaemonCliConfig,
): { ok: true; options: FirecrackerLeaseProviderOptions } | { ok: false; error: string } {
  const fc = cfg.firecracker;
  if (!fc) {
    return { ok: false, error: "Firecracker configuration missing" };
  }
  if (!fc.manifestPath || !fc.manifestKeyPath) {
    return {
      ok: false,
      error:
        "Firecracker backend requires --fc-manifest (BELLJAR_FC_MANIFEST) and --fc-manifest-key (BELLJAR_FC_MANIFEST_KEY)",
    };
  }
  if (!existsSync(fc.manifestPath)) {
    return { ok: false, error: `Firecracker manifest not found: ${fc.manifestPath}` };
  }
  const manifest = JSON.parse(readFileSync(fc.manifestPath, "utf8")) as SignedCohortManifest;
  const manifestPublicKeyPem = fc.manifestKeyPath.includes("BEGIN PUBLIC KEY")
    ? fc.manifestKeyPath
    : readFileSync(fc.manifestKeyPath, "utf8");

  if (fc.kernelPath && manifest.payload.kernelPath !== fc.kernelPath) {
    return {
      ok: false,
      error: `--fc-kernel (${fc.kernelPath}) does not match signed manifest kernelPath (${manifest.payload.kernelPath})`,
    };
  }
  if (fc.rootfsPath && manifest.payload.rootfsPath !== fc.rootfsPath) {
    return {
      ok: false,
      error: `--fc-rootfs (${fc.rootfsPath}) does not match signed manifest rootfsPath (${manifest.payload.rootfsPath})`,
    };
  }

  return {
    ok: true,
    options: {
      manifest,
      manifestPublicKeyPem,
      verifyManifestFilesOnDisk: true,
      bootStrategy: fc.warmPoolSize > 0 ? "warm_vm_pool" : "cold_vm",
      ...(fc.binaryPath ? { firecrackerBinaryPath: fc.binaryPath } : {}),
      vcpuCount: fc.vcpuCount,
      memSizeMib: fc.memSizeMib,
      warmVmPoolSize: fc.warmPoolSize,
      warmChrome: fc.warmChrome,
      autoRefill: fc.warmPoolSize > 0,
      prewarmPageCache: fc.prewarmPageCache,
      displayMode: fc.xvfb ? "xvfb" : "headless",
      graphicsMode: fc.lavapipe ? "lavapipe" : "default",
      egressTransport: fc.egressTransport ?? "vsock_connect",
      ...(fc.netnsAllowIpOnlyDomainPolicy ? { netnsTap: { allowIpOnlyDomainPolicy: true } } : {}),
      maxConcurrent: cfg.maxConcurrent,
    },
  };
}

function writeAtomicPrivateFile(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmp, content, { encoding: "utf8", mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

export function readSecretFromFileOrEnv(
  filePath: string | undefined,
  envVal: string | undefined,
): string | undefined {
  if (filePath && filePath.trim().length > 0) {
    const fromFile = readFileSync(filePath.trim(), "utf8").trim();
    return fromFile.length > 0 ? fromFile : undefined;
  }
  const fromEnv = envVal?.trim();
  return fromEnv && fromEnv.length > 0 ? fromEnv : undefined;
}

export async function runDaemonMain(argv: readonly string[]): Promise<number> {
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(daemonUsage());
    return 0;
  }

  const parsed = parseDaemonCliArgs(argv, process.env);
  if (!parsed.ok) {
    console.error(parsed.error);
    return 1;
  }
  const cfg = parsed.config;

  let firecrackerProviderOptions: FirecrackerLeaseProviderOptions | undefined;
  if (cfg.backend === "firecracker") {
    const fcLoaded = loadFirecrackerProviderOptionsFromConfig(cfg);
    if (!fcLoaded.ok) {
      console.error(fcLoaded.error);
      return 1;
    }
    firecrackerProviderOptions = fcLoaded.options;
  }

  let configuredApiKey: string | undefined;
  let configuredCapacityKey: string | undefined;
  let routerServiceToken: string | undefined;
  let adminToken: string | undefined;
  try {
    configuredApiKey = readSecretFromFileOrEnv(cfg.apiKeyFile, process.env.BELLJAR_DAEMON_API_KEY);
    configuredCapacityKey = readSecretFromFileOrEnv(
      cfg.capacityKeyFile,
      process.env.BELLJAR_DAEMON_CAPACITY_KEY,
    );
    routerServiceToken = readSecretFromFileOrEnv(
      cfg.routerServiceTokenFile,
      process.env.BELLJAR_DAEMON_ROUTER_SERVICE_TOKEN,
    );
    adminToken = readSecretFromFileOrEnv(cfg.adminTokenFile, process.env.BELLJAR_DAEMON_ADMIN_TOKEN);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }

  let apiKey = configuredApiKey;
  if (!apiKey) {
    // Router-fronted nodes may run without a direct key: the random one is never shown, so direct access stays off.
    apiKey = `belljar_sk_${randomBytes(24).toString("base64url")}`;
    if (!routerServiceToken) {
      if (!cfg.ephemeralDevKey && !process.stderr.isTTY) {
        console.error(
          "belljar-daemon: no API key configured. Set BELLJAR_DAEMON_API_KEY, pass --api-key-file <path>, or pass --ephemeral-dev-key.",
        );
        return 1;
      }
      console.error(`belljar-daemon: ephemeral dev API key (dev only, changes every boot): ${apiKey}`);
    }
  }
  const capacityKey = configuredCapacityKey ?? `belljar_cap_${randomBytes(24).toString("base64url")}`;

  let doneResolve!: () => void;
  const donePromise = new Promise<void>((resolve) => {
    doneResolve = resolve;
  });

  const daemonOptions: CreateDaemonOptions = {
    ...(cfg.nodeId ? { nodeId: cfg.nodeId } : {}),
    hostname: cfg.host,
    port: cfg.port,
    backend: cfg.backend,
    localProviderOptions: {
      maxConcurrent: cfg.maxConcurrent,
      warmPoolSize: cfg.warmPoolSize,
    },
    ...(firecrackerProviderOptions ? { firecrackerProviderOptions } : {}),
    ...(cfg.asyncReap ? { asyncReap: true } : {}),
    apiKeys: [
      {
        keyId: "default",
        key: apiKey,
        principalId: process.env.BELLJAR_DAEMON_PRINCIPAL?.trim() || "local-user",
        capabilityCeiling: "full",
        allowPublicInternet: true,
        allowAnyLoopback: cfg.allowAnyLoopback,
      },
    ],
    ...(routerServiceToken
      ? {
          routerServiceTokens: [
            {
              tokenId: "router-default",
              token: routerServiceToken,
              capabilityCeiling: "full",
              allowPublicInternet: true,
              allowAnyLoopback: false,
            },
          ],
        }
      : {}),
    capacityReaderKeys: [capacityKey],
    ...(adminToken ? { adminTokens: [adminToken] } : {}),
    ...(cfg.journalDbPath ? { journalDbPath: cfg.journalDbPath } : {}),
    ...(cfg.idleShutdownMs !== undefined
      ? {
          idleShutdownMs: cfg.idleShutdownMs,
          onIdleShutdown: () => doneResolve(),
        }
      : {}),
    handleSignals: true,
    onSignalExit: () => doneResolve(),
  };

  const server = startDaemon(daemonOptions);

  if (cfg.locatorFile) {
    writeAtomicPrivateFile(
      cfg.locatorFile,
      `${JSON.stringify(
        {
          url: server.origin,
          pid: process.pid,
          nodeId: server.nodeId,
          bootId: server.bootId,
          startedAtMs: Date.now(),
        },
        null,
        2,
      )}\n`,
    );
  } else {
    console.log(
      JSON.stringify({
        event: "daemon_listening",
        url: server.origin,
        nodeId: server.nodeId,
        bootId: server.bootId,
        backend: cfg.backend,
        asyncReap: cfg.asyncReap,
        pid: process.pid,
      }),
    );
  }

  await donePromise;
  return 0;
}

if (import.meta.main) {
  const code = await runDaemonMain(process.argv.slice(2));
  process.exit(code);
}
