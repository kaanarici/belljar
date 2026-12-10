#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import type {
  FirecrackerEgressTransport,
  FirecrackerLeaseProviderOptions,
  SignedCohortManifest,
} from "@belljar/sandbox";
import { type CreateDaemonOptions, startDaemon } from "./factory.ts";

function parseBoolEnv(env: Record<string, string | undefined>, name: string, fallback: boolean): boolean {
  const raw = env[name]?.trim().toLowerCase();
  if (raw === "1" || raw === "true") return true;
  if (raw === "0" || raw === "false") return false;
  return fallback;
}

export interface ParsedDaemonCliConfig {
  host: string;
  port: number;
  backend: "local" | "firecracker";
  nodeId?: string;
  journalDbPath?: string;
  locatorFile?: string;
  apiKeyFile?: string;
  ephemeralDevKey?: boolean;
  capacityKeyFile?: string;
  routerServiceTokenFile?: string;
  adminTokenFile?: string;
  idleShutdownMs?: number;
  maxConcurrent: number;
  warmPoolSize: number;
  allowAnyLoopback: boolean;
  asyncReap: boolean;
  firecracker?: {
    kernelPath?: string;
    rootfsPath?: string;
    manifestPath?: string;
    manifestKeyPath?: string;
    binaryPath?: string;
    warmPoolSize: number;
    vcpuCount: number;
    memSizeMib: number;
    xvfb: boolean;
    lavapipe: boolean;
    warmChrome: boolean;
    prewarmPageCache: boolean;
    egressTransport?: FirecrackerEgressTransport;
    netnsAllowIpOnlyDomainPolicy?: boolean;
  };
}

export function daemonUsage(): string {
  return [
    "belljar daemon [options]",
    "",
    "Run a single-host Belljar lease and sidecar ops daemon.",
    "",
    "Options:",
    "  --host <addr>                      Bind host (default: 127.0.0.1, env: BELLJAR_DAEMON_HOST)",
    "  --port <n>                         Bind port (default: 8790, env: BELLJAR_DAEMON_PORT)",
    "  --backend <local|firecracker>      Isolation backend (default: local, env: BELLJAR_DAEMON_BACKEND)",
    "  --node-id <id>                     Node identifier (env: BELLJAR_DAEMON_NODE_ID)",
    "  --journal-db <path>                Durable lease journal SQLite path (env: BELLJAR_DAEMON_JOURNAL_DB)",
    "  --locator-file <path>              Write private daemon locator JSON file",
    "  --api-key-file <path>              Direct API key file (env: BELLJAR_DAEMON_API_KEY_FILE / BELLJAR_DAEMON_API_KEY)",
    "  --ephemeral-dev-key                Generate a per-boot dev API key and print it to stderr",
    "                                     (implied on a TTY; env: BELLJAR_DAEMON_EPHEMERAL_DEV_KEY=1)",
    "  --capacity-key-file <path>         Capacity reader key file (env: BELLJAR_DAEMON_CAPACITY_KEY_FILE)",
    "  --router-service-token-file <path> Router service token file (env: BELLJAR_DAEMON_ROUTER_SERVICE_TOKEN_FILE)",
    "  --admin-token-file <path>          Admin drain token file (env: BELLJAR_DAEMON_ADMIN_TOKEN_FILE)",
    "  --max-concurrent <n>               Max concurrent leases (default: 8, env: BELLJAR_DAEMON_MAX_CONCURRENT)",
    "  --warm-pool <n>                    Warm browser pool size (default: 0, env: BELLJAR_DAEMON_WARM_POOL)",
    "  --idle-shutdown-ms <ms>            Auto-shutdown after idle duration in ms",
    "  --allow-loopback-egress            Allow direct API key leases to request loopback egress origins",
    "                                     (default: disabled; env: BELLJAR_DAEMON_ALLOW_LOOPBACK_EGRESS=1)",
    "  --async-reap                       Enable instant-revoke async background reap (env: BELLJAR_DAEMON_ASYNC_REAP=1)",
    "  --fc-manifest <path>               Signed Firecracker cohort manifest (env: BELLJAR_FC_MANIFEST)",
    "  --fc-manifest-key <path>           Ed25519 public key for manifest verification (env: BELLJAR_FC_MANIFEST_KEY)",
    "  --fc-kernel <path>                 Expected kernel path in manifest (env: BELLJAR_FC_KERNEL)",
    "  --fc-rootfs <path>                 Expected rootfs path in manifest (env: BELLJAR_FC_ROOTFS)",
    "  --fc-binary <path>                 Firecracker binary path (env: BELLJAR_FC_BINARY)",
    "  --fc-warm-pool <n>                 Firecracker warm VM pool size (env: BELLJAR_FC_WARM_POOL)",
    "  --fc-vcpu <n>                      Guest vCPU count 1-32 (default: 2, env: BELLJAR_FC_VCPU)",
    "  --fc-mem-mib <n>                   Guest RAM MiB >=768 (default: 2048, env: BELLJAR_FC_MEM_MIB)",
    "  --fc-xvfb                          Run guest Chrome under Xvfb (env: BELLJAR_FC_XVFB=1)",
    "  --fc-lavapipe                      Enable Mesa Lavapipe software WebGL (env: BELLJAR_FC_LAVAPIPE=1)",
    "  --fc-warm-chrome                   Pre-warm guest Chrome inside warm VMs (env: BELLJAR_FC_WARM_CHROME=1)",
    "  --fc-prewarm-cache                 Prewarm host page cache for VM images (env: BELLJAR_FC_PREWARM_CACHE=1)",
    "  --fc-egress-transport <mode>       Guest egress transport: vsock_connect|netns_tap",
    "                                     (default: vsock_connect, env: BELLJAR_FC_EGRESS_TRANSPORT)",
    "  --fc-netns-allow-ip-only-domain-policy",
    "                                     Opt in to IP-only domain policy on netns_tap",
    "                                     (env: BELLJAR_FC_NETNS_ALLOW_IP_ONLY_DOMAIN_POLICY=1)",
    "  -h, --help                         Show this help text and exit",
  ].join("\n");
}

function parseStrictPositiveInt(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const n = Number.parseInt(raw, 10);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function parseStrictNonNegativeInt(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const n = Number.parseInt(raw, 10);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

export function parseDaemonCliArgs(
  argv: readonly string[],
  env: Record<string, string | undefined> = process.env,
): { ok: true; config: ParsedDaemonCliConfig } | { ok: false; error: string } {
  let values: Record<string, string | boolean | undefined>;
  try {
    const parsed = parseArgs({
      args: [...argv],
      strict: true,
      allowPositionals: false,
      options: {
        host: { type: "string" },
        port: { type: "string" },
        backend: { type: "string" },
        "node-id": { type: "string" },
        "journal-db": { type: "string" },
        "locator-file": { type: "string" },
        "api-key-file": { type: "string" },
        "ephemeral-dev-key": { type: "boolean" },
        "capacity-key-file": { type: "string" },
        "router-service-token-file": { type: "string" },
        "admin-token-file": { type: "string" },
        "idle-shutdown-ms": { type: "string" },
        "max-concurrent": { type: "string" },
        "warm-pool": { type: "string" },
        "allow-loopback-egress": { type: "boolean" },
        "async-reap": { type: "boolean" },
        "fc-kernel": { type: "string" },
        "fc-rootfs": { type: "string" },
        "fc-manifest": { type: "string" },
        "fc-manifest-key": { type: "string" },
        "fc-binary": { type: "string" },
        "fc-warm-pool": { type: "string" },
        "fc-vcpu": { type: "string" },
        "fc-mem-mib": { type: "string" },
        "fc-xvfb": { type: "boolean" },
        "fc-lavapipe": { type: "boolean" },
        "fc-prewarm-cache": { type: "boolean" },
        "fc-warm-chrome": { type: "boolean" },
        "fc-egress-transport": { type: "string" },
        "fc-netns-allow-ip-only-domain-policy": { type: "boolean" },
      },
    });
    values = parsed.values;
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }

  const str = (key: string): string | undefined => {
    const val = values[key];
    return typeof val === "string" && val.trim().length > 0 ? val.trim() : undefined;
  };
  const flag = (key: string, envName: string, fallback = false): boolean => {
    if (values[key] === true) return true;
    return parseBoolEnv(env, envName, fallback);
  };

  const host = str("host") ?? env.BELLJAR_DAEMON_HOST?.trim() ?? "127.0.0.1";
  const portRaw = str("port") ?? env.BELLJAR_DAEMON_PORT?.trim() ?? "8790";
  const port = parseStrictNonNegativeInt(portRaw);
  if (port === null || port > 65535) {
    return { ok: false, error: `Invalid --port: ${portRaw}` };
  }
  const backendRaw = str("backend") ?? env.BELLJAR_DAEMON_BACKEND?.trim() ?? "local";
  if (backendRaw !== "local" && backendRaw !== "firecracker") {
    return { ok: false, error: `Invalid --backend: ${backendRaw} (expected local|firecracker)` };
  }

  const nodeId = str("node-id") ?? env.BELLJAR_DAEMON_NODE_ID?.trim();
  const journalDbPath = str("journal-db") ?? env.BELLJAR_DAEMON_JOURNAL_DB?.trim();
  const locatorFile = str("locator-file");
  const apiKeyFile = str("api-key-file") ?? env.BELLJAR_DAEMON_API_KEY_FILE?.trim();
  const ephemeralDevKey = flag("ephemeral-dev-key", "BELLJAR_DAEMON_EPHEMERAL_DEV_KEY", false);
  const capacityKeyFile = str("capacity-key-file") ?? env.BELLJAR_DAEMON_CAPACITY_KEY_FILE?.trim();
  const routerServiceTokenFile =
    str("router-service-token-file") ?? env.BELLJAR_DAEMON_ROUTER_SERVICE_TOKEN_FILE?.trim();
  const adminTokenFile = str("admin-token-file") ?? env.BELLJAR_DAEMON_ADMIN_TOKEN_FILE?.trim();
  const idleShutdownRaw = str("idle-shutdown-ms");
  let idleShutdownMs: number | undefined;
  if (idleShutdownRaw !== undefined) {
    const parsedIdle = parseStrictPositiveInt(idleShutdownRaw);
    if (parsedIdle === null) {
      return { ok: false, error: `Invalid --idle-shutdown-ms: ${idleShutdownRaw}` };
    }
    idleShutdownMs = parsedIdle;
  }
  const maxConcurrentRaw = str("max-concurrent") ?? env.BELLJAR_DAEMON_MAX_CONCURRENT?.trim();
  let maxConcurrent = 8;
  if (maxConcurrentRaw !== undefined) {
    const parsedMaxConcurrent = parseStrictPositiveInt(maxConcurrentRaw);
    if (parsedMaxConcurrent === null) {
      return { ok: false, error: `Invalid --max-concurrent: ${maxConcurrentRaw}` };
    }
    maxConcurrent = parsedMaxConcurrent;
  }
  const warmPoolRaw = str("warm-pool") ?? env.BELLJAR_DAEMON_WARM_POOL?.trim();
  let warmPoolSize = 0;
  if (warmPoolRaw !== undefined) {
    const parsedWarmPool = parseStrictNonNegativeInt(warmPoolRaw);
    if (parsedWarmPool === null) {
      return { ok: false, error: `Invalid --warm-pool: ${warmPoolRaw}` };
    }
    warmPoolSize = parsedWarmPool;
  }
  // Never auto-enable loopback egress on 127.0.0.1 (a reverse proxy or fleet router commonly fronts a loopback daemon).
  const allowAnyLoopback = flag("allow-loopback-egress", "BELLJAR_DAEMON_ALLOW_LOOPBACK_EGRESS", false);
  const asyncReap = flag("async-reap", "BELLJAR_DAEMON_ASYNC_REAP", false);

  const fcKernel = str("fc-kernel") ?? env.BELLJAR_FC_KERNEL?.trim();
  const fcRootfs = str("fc-rootfs") ?? env.BELLJAR_FC_ROOTFS?.trim();
  const fcManifest = str("fc-manifest") ?? env.BELLJAR_FC_MANIFEST?.trim();
  const fcManifestKey = str("fc-manifest-key") ?? env.BELLJAR_FC_MANIFEST_KEY?.trim();
  const fcBinary = str("fc-binary") ?? env.BELLJAR_FC_BINARY?.trim();
  const fcWarmPoolRaw = str("fc-warm-pool") ?? env.BELLJAR_FC_WARM_POOL?.trim();
  let fcWarmPoolSize = warmPoolSize;
  if (fcWarmPoolRaw !== undefined) {
    const parsedFcWarmPool = parseStrictNonNegativeInt(fcWarmPoolRaw);
    if (parsedFcWarmPool === null) {
      return { ok: false, error: `Invalid --fc-warm-pool: ${fcWarmPoolRaw}` };
    }
    fcWarmPoolSize = parsedFcWarmPool;
  }

  const fcVcpuRaw = str("fc-vcpu") ?? env.BELLJAR_FC_VCPU?.trim() ?? "2";
  const fcVcpu = parseStrictPositiveInt(fcVcpuRaw);
  if (fcVcpu === null || fcVcpu > 32) {
    return { ok: false, error: `Invalid --fc-vcpu: ${fcVcpuRaw}` };
  }

  const fcMemRaw = str("fc-mem-mib") ?? env.BELLJAR_FC_MEM_MIB?.trim() ?? "2048";
  const fcMemMib = parseStrictPositiveInt(fcMemRaw);
  if (fcMemMib === null || fcMemMib < 768) {
    return { ok: false, error: `Invalid --fc-mem-mib: ${fcMemRaw} (minimum 768 MiB)` };
  }

  const fcXvfb = flag("fc-xvfb", "BELLJAR_FC_XVFB", false);
  const fcLavapipe = flag("fc-lavapipe", "BELLJAR_FC_LAVAPIPE", false);
  const fcPrewarmCache = flag("fc-prewarm-cache", "BELLJAR_FC_PREWARM_CACHE", false);
  const fcWarmChrome = flag("fc-warm-chrome", "BELLJAR_FC_WARM_CHROME", fcWarmPoolSize > 0);
  const fcEgressTransportRaw = str("fc-egress-transport") ?? env.BELLJAR_FC_EGRESS_TRANSPORT?.trim();
  let fcEgressTransport: FirecrackerEgressTransport | undefined;
  if (fcEgressTransportRaw !== undefined) {
    if (fcEgressTransportRaw !== "vsock_connect" && fcEgressTransportRaw !== "netns_tap") {
      return {
        ok: false,
        error: `Invalid --fc-egress-transport: ${fcEgressTransportRaw} (expected vsock_connect|netns_tap)`,
      };
    }
    fcEgressTransport = fcEgressTransportRaw;
  }
  const fcNetnsAllowIpOnlyDomainPolicy = flag(
    "fc-netns-allow-ip-only-domain-policy",
    "BELLJAR_FC_NETNS_ALLOW_IP_ONLY_DOMAIN_POLICY",
    false,
  );

  return {
    ok: true,
    config: {
      host,
      port,
      backend: backendRaw,
      ...(nodeId ? { nodeId } : {}),
      ...(journalDbPath ? { journalDbPath } : {}),
      ...(locatorFile ? { locatorFile } : {}),
      ...(apiKeyFile ? { apiKeyFile } : {}),
      ...(ephemeralDevKey ? { ephemeralDevKey: true } : {}),
      ...(capacityKeyFile ? { capacityKeyFile } : {}),
      ...(routerServiceTokenFile ? { routerServiceTokenFile } : {}),
      ...(adminTokenFile ? { adminTokenFile } : {}),
      ...(idleShutdownMs !== undefined && Number.isFinite(idleShutdownMs) && idleShutdownMs > 0
        ? { idleShutdownMs }
        : {}),
      maxConcurrent,
      warmPoolSize,
      allowAnyLoopback,
      asyncReap,
      ...(backendRaw === "firecracker"
        ? {
            firecracker: {
              ...(fcKernel ? { kernelPath: fcKernel } : {}),
              ...(fcRootfs ? { rootfsPath: fcRootfs } : {}),
              ...(fcManifest ? { manifestPath: fcManifest } : {}),
              ...(fcManifestKey ? { manifestKeyPath: fcManifestKey } : {}),
              ...(fcBinary ? { binaryPath: fcBinary } : {}),
              warmPoolSize: fcWarmPoolSize,
              vcpuCount: fcVcpu,
              memSizeMib: fcMemMib,
              xvfb: fcXvfb,
              lavapipe: fcLavapipe,
              warmChrome: fcWarmChrome,
              prewarmPageCache: fcPrewarmCache,
              ...(fcEgressTransport ? { egressTransport: fcEgressTransport } : {}),
              ...(fcNetnsAllowIpOnlyDomainPolicy ? { netnsAllowIpOnlyDomainPolicy: true } : {}),
            },
          }
        : {}),
    },
  };
}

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
