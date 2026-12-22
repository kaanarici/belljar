#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { ArtifactCli } from "@belljar/contracts";
import { AuditCli } from "@belljar/contracts/audit";
import { ControlStoreCli } from "@belljar/contracts/control-store";
import { parsePemCertificates } from "@belljar/contracts/proxy";
import type { FirecrackerLeaseProviderOptions, SignedCohortManifest } from "@belljar/sandbox";
import { startAgent } from "./agent-front.ts";
import { daemonUsage, type ParsedDaemonCliConfig, parseDaemonCliArgs } from "./daemon-options.ts";
import { type CreateDaemonOptions, startDaemon } from "./factory.ts";
import { runOwner } from "./owner-process.ts";
import { LoginFolder, type LoginPlace } from "./profile-dir.ts";

const { toArgv: artifactStoreArgs, open: openArtifactStore } = ArtifactCli;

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

/** argv that runs this same binary's daemon, compiled or from source. */
function selfDaemonCommand(): string[] {
  const main = Bun.main;
  if (main.startsWith("/$bunfs/") || main.includes("~BUN")) return [process.execPath, "daemon"];
  // Only this file run directly is already the daemon; every other way in is the CLI, under whatever name.
  return basename(main) === "main.ts" ? [process.execPath, main] : [process.execPath, main, "daemon"];
}

/** Owner processes launch the exact same engine slot as the daemon that spawned them. */
function engineSlotArgs(slot: ParsedDaemonCliConfig["engineSlot"]): string[] {
  if (!slot) return [];
  return [
    ...(slot.executablePath ? ["--chrome-path", slot.executablePath] : []),
    ...(slot.expectedDigest ? ["--chrome-digest", slot.expectedDigest] : []),
    ...(slot.label ? ["--engine-label", slot.label] : []),
    ...(slot.extraArgs ?? []).map((arg) => `--chrome-arg=${arg}`),
    ...(slot.capabilities?.nativeCrossOsPersona ? ["--engine-native-cross-os"] : []),
  ];
}

/** Flags an owner needs to serve its lease exactly as this daemon would. */
function ownerArgs(cfg: ParsedDaemonCliConfig, nodeId: string): string[] {
  return [
    "--node-id",
    nodeId,
    "--backend",
    "local",
    "--warm-pool",
    "0",
    "--max-concurrent",
    "1",
    ...(cfg.allowAnyLoopback ? ["--allow-loopback-egress"] : []),
    ...(cfg.asyncReap ? ["--async-reap"] : []),
    ...(cfg.caBundlePath ? ["--ca-bundle", cfg.caBundlePath] : []),
    ...engineSlotArgs(cfg.engineSlot),
    ...(cfg.apiKeyFile ? ["--api-key-file", cfg.apiKeyFile] : []),
    // The default is not passed on as if it were chosen; the owner finds it the same way.
    ...(cfg.profiles.chosen.dir ? ["--profile-dir", cfg.profiles.dir] : []),
    ...(cfg.profiles.chosen.keyFile ? ["--profile-key-file", cfg.profiles.keyFile] : []),
    ...artifactStoreArgs(cfg.artifactStore),
    // Owners append to the same audit DB and SIEM; the agent front alone runs scheduled exports.
    ...Object.entries(cfg.audit).flatMap(([flag, value]) =>
      flag === "audit-export-interval-ms" ? [] : [`--${flag}`, value],
    ),
    // Owners share the durable webhook, DLQ and graduated-read store; the key stays in its file or env.
    ...Object.entries(cfg.controlStore).flatMap(([flag, value]) => [`--${flag}`, value]),
  ];
}

/** Reads and validates the `--ca-bundle` PEM file; any missing or invalid bundle refuses to start. */
export function readCaBundle(
  path: string | undefined,
): { ok: true; pem?: string } | { ok: false; error: string } {
  if (!path) return { ok: true };
  try {
    const pem = readFileSync(path, "utf8");
    parsePemCertificates(pem);
    return { ok: true, pem };
  } catch (error) {
    return {
      ok: false,
      error: `Invalid --ca-bundle: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/** The signed Firecracker cohort and the `--ca-bundle` PEM; any bad file refuses to start. */
function readStartupFiles(
  cfg: ParsedDaemonCliConfig,
):
  | { ok: true; firecrackerProviderOptions?: FirecrackerLeaseProviderOptions; caBundlePem?: string }
  | { ok: false; error: string } {
  const ca = readCaBundle(cfg.caBundlePath);
  if (!ca.ok) return ca;
  const caBundlePem = ca.pem ? { caBundlePem: ca.pem } : {};
  if (cfg.backend !== "firecracker") return { ok: true, ...caBundlePem };
  const fc = loadFirecrackerProviderOptionsFromConfig(cfg);
  return fc.ok ? { ok: true, firecrackerProviderOptions: fc.options, ...caBundlePem } : fc;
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

type Announced = {
  origin: string;
  nodeId: string;
  bootId: string;
  listenerSource?: string;
  adopted?: number;
};

/** Runs the agent front: sessions live in owner processes under `--owner-dir` and survive this process. */
function startAgentForConfig(
  cfg: ParsedDaemonCliConfig,
  nodeId: string,
  daemon: CreateDaemonOptions,
  apiKey: string,
  logins: LoginPlace,
  onExit: () => void,
): Promise<Announced> {
  if (!cfg.audit["audit-db"] || cfg.audit["audit-db"] === ":memory:") {
    console.error(
      "belljar-daemon: --owner-dir without a file-backed --audit-db keeps owner audit events process-local; pass --audit-db <path> for unified audit queries.",
    );
  }
  // Owners keep an in-memory journal; inheriting the agent's would mark the agent's leases lost.
  const { BELLJAR_DAEMON_JOURNAL_DB: _journal, ...env } = process.env;
  const maxPending = Number.parseInt(env.BELLJAR_AGENT_MAX_PENDING_CONNECTIONS ?? "", 10);
  return startAgent({
    dir: cfg.ownerDir as string,
    hostname: cfg.host,
    port: cfg.port,
    maxOwners: cfg.maxConcurrent,
    ...(maxPending > 0 ? { maxPendingConnections: maxPending } : {}),
    ownerCommand: [...selfDaemonCommand(), ...ownerArgs(cfg, nodeId)],
    ownerEnv: { ...env, BELLJAR_DAEMON_API_KEY: apiKey },
    logins,
    daemon,
    onExit,
  });
}

/** Writes the private locator file, or prints where the daemon listens. */
function announce(cfg: ParsedDaemonCliConfig, server: Announced): void {
  const owner =
    server.listenerSource !== undefined
      ? { listenerSource: server.listenerSource, adoptedOwners: server.adopted }
      : {};
  const where = {
    url: server.origin,
    pid: process.pid,
    nodeId: server.nodeId,
    bootId: server.bootId,
    ...owner,
  };
  if (cfg.locatorFile) {
    writeAtomicPrivateFile(
      cfg.locatorFile,
      `${JSON.stringify({ ...where, startedAtMs: Date.now() }, null, 2)}\n`,
    );
  } else {
    console.log(
      JSON.stringify({ event: "daemon_listening", ...where, backend: cfg.backend, asyncReap: cfg.asyncReap }),
    );
  }
}

/** Opens the artifact store, the audit log that exports into it, then the control store. */
async function openStores(cfg: ParsedDaemonCliConfig) {
  const artifacts = openArtifactStore(cfg.artifactStore);
  if (!artifacts.ok) return artifacts;
  const nodeId = cfg.nodeId ?? `node-${randomBytes(4).toString("hex")}`;
  const audit = await AuditCli.openService(cfg.audit, process.env, {
    nodeId,
    ...(artifacts.store ? { artifactStore: artifacts.store } : {}),
    // The operator who allows loopback egress may also point the SIEM at a local collector.
    allowLoopbackWebhooks: cfg.allowAnyLoopback,
  });
  if (!audit.ok) return audit;
  const control = await ControlStoreCli.openStore(cfg.controlStore, process.env);
  if (!control.ok) {
    await audit.service.close();
    return control;
  }
  const { store: controlStore } = control;
  return { ok: true, nodeId, artifactStore: artifacts.store, audit: audit.service, controlStore } as const;
}

/** Session owners cannot serve a fleet router: router and capacity credentials are refused with `--owner-dir`. */
function ownersWithFleetCredentials(cfg: ParsedDaemonCliConfig): boolean {
  const env = process.env;
  const fleet =
    cfg.routerServiceTokenFile ||
    env.BELLJAR_DAEMON_ROUTER_SERVICE_TOKEN?.trim() ||
    cfg.capacityKeyFile ||
    env.BELLJAR_DAEMON_CAPACITY_KEY?.trim();
  return Boolean(cfg.ownerDir && fleet);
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
  if (ownersWithFleetCredentials(cfg)) {
    console.error(
      "fleet_owners_unsupported: --owner-dir cannot be combined with fleet router credentials (--router-service-token-file, --capacity-key-file, or env equivalents)",
    );
    return 1;
  }

  const files = readStartupFiles(cfg);
  if (!files.ok) {
    console.error(files.error);
    return 1;
  }
  const { firecrackerProviderOptions, caBundlePem } = files;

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
  const stores = await openStores(cfg);
  if (!stores.ok) {
    console.error(stores.error);
    return 1;
  }
  const { nodeId, artifactStore, audit, controlStore } = stores;

  let doneResolve!: () => void;
  const donePromise = new Promise<void>((resolve) => {
    doneResolve = resolve;
  });

  const principalId = process.env.BELLJAR_DAEMON_PRINCIPAL?.trim() || "local-user";
  const folder = new LoginFolder(cfg.profiles);
  const logins = { dir: cfg.profiles.dir, keyFile: cfg.profiles.keyFile, principalId };
  const daemonOptions: CreateDaemonOptions = {
    nodeId,
    auditService: audit,
    hostname: cfg.host,
    port: cfg.port,
    backend: cfg.backend,
    localProviderOptions: {
      maxConcurrent: cfg.maxConcurrent,
      warmPoolSize: cfg.warmPoolSize,
    },
    ...(cfg.engineSlot ? { engineSlot: cfg.engineSlot } : {}),
    ...(firecrackerProviderOptions ? { firecrackerProviderOptions } : {}),
    ...(cfg.asyncReap ? { asyncReap: true } : {}),
    ...(caBundlePem ? { caBundlePem } : {}),
    apiKeys: [
      {
        keyId: "default",
        key: apiKey,
        principalId,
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
    ...(artifactStore ? { artifactStore } : {}),
    profileStore: folder.serverStore(),
    ...(controlStore ? { controlStore } : {}),
    ...(cfg.idleShutdownMs !== undefined
      ? {
          idleShutdownMs: cfg.idleShutdownMs,
          onIdleShutdown: () => doneResolve(),
        }
      : {}),
    handleSignals: true,
    onSignalExit: () => doneResolve(),
  };

  try {
    if (cfg.ownerSlot && cfg.ownerDir && cfg.publicOrigin) {
      return await runOwner({
        dir: cfg.ownerDir,
        slot: cfg.ownerSlot,
        origin: cfg.publicOrigin,
        daemon: daemonOptions,
        onServer: (now) => folder.serverIs(logins, now),
      });
    }
    const server = cfg.ownerDir
      ? await startAgentForConfig(cfg, nodeId, daemonOptions, apiKey, logins, () => doneResolve())
      : startDaemon(daemonOptions);
    announce(cfg, server);
    await donePromise;
    return 0;
  } finally {
    await audit.close();
    await controlStore?.close();
  }
}

if (import.meta.main) {
  const code = await runDaemonMain(process.argv.slice(2));
  process.exit(code);
}
