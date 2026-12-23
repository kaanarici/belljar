#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type ArtifactStore,
  encryptionKey,
  HostAdmission,
  OptionError,
  openArtifacts,
  parsePemCertificates,
  selfCommand,
  writeAtomicPrivateFile,
} from "@belljar/contracts";
import { EncryptedProfileStore, openProfileFolder, ProfileError, parseProfileKey } from "@belljar/runtime";
import type { FirecrackerLeaseProviderOptions, SignedCohortManifest } from "@belljar/sandbox";
import { type DaemonOptions, startDaemon } from "./factory.ts";
import { type DaemonConfig, daemonUsage, parseDaemonOptions } from "./options.ts";
import { Owners } from "./owners.ts";
import { artifactProfiles } from "./profiles.ts";

function firecrackerOptions(config: DaemonConfig): FirecrackerLeaseProviderOptions {
  const { "fc-manifest": manifestPath, "fc-manifest-key": key } = config;
  if (!manifestPath || !key)
    throw new OptionError(
      "Firecracker backend requires --fc-manifest (BELLJAR_FC_MANIFEST) and --fc-manifest-key (BELLJAR_FC_MANIFEST_KEY)",
    );
  const manifest: SignedCohortManifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  for (const [name, signed] of [
    ["fc-kernel", manifest.payload.kernelPath],
    ["fc-rootfs", manifest.payload.rootfsPath],
  ] as const)
    if (config[name] && config[name] !== signed)
      throw new OptionError(`--${name} (${config[name]}) does not match the signed manifest (${signed})`);
  const warmVmPoolSize = config["fc-warm-pool"] ?? config["warm-pool"];
  return {
    manifest,
    manifestPublicKeyPem: key.includes("BEGIN PUBLIC KEY") ? key : readFileSync(key, "utf8"),
    verifyManifestFilesOnDisk: true,
    bootStrategy: warmVmPoolSize > 0 ? "warm_vm_pool" : "cold_vm",
    firecrackerBinaryPath: config["fc-binary"],
    vcpuCount: config["fc-vcpu"],
    memSizeMib: config["fc-mem-mib"],
    warmVmPoolSize,
    warmChrome: config["fc-warm-chrome"] ?? warmVmPoolSize > 0,
    prewarmPageCache: config["fc-prewarm-cache"],
    displayMode: config["fc-xvfb"] ? "xvfb" : "headless",
    graphicsMode: config["fc-lavapipe"] ? "lavapipe" : "default",
    egressTransport: config["fc-egress-transport"],
    netnsTap: config["fc-netns-allow-ip-only-domain-policy"] ? { allowIpOnlyDomainPolicy: true } : undefined,
    maxConcurrent: config["max-concurrent"],
  };
}

/** The key direct callers use. Without one, a daemon behind a router keeps a key nobody knows. */
function apiKeyFor(config: DaemonConfig): string {
  const key = config["api-key"];
  if (key) return key;
  const made = `belljar_sk_${randomBytes(24).toString("base64url")}`;
  if (config["router-service-token"]) return made;
  if (!config["ephemeral-dev-key"] && !process.stderr.isTTY)
    throw new OptionError(
      "belljar-daemon: no API key configured. Set BELLJAR_API_KEY, pass --api-key-file <path>, or pass --ephemeral-dev-key.",
    );
  console.error(`belljar-daemon: ephemeral dev API key (dev only, changes every boot): ${made}`);
  return made;
}

function readCaBundle(path: string | undefined): string | undefined {
  if (!path) return undefined;
  try {
    const pem = readFileSync(path, "utf8");
    parsePemCertificates(pem);
    return pem;
  } catch (error) {
    throw new OptionError(`Invalid --ca-bundle: ${(error as Error).message}`);
  }
}

const admissionFor = ({ "max-memory-mib": maxMemoryMiB }: DaemonConfig) =>
  maxMemoryMiB === 0 ? (false as const) : { maxMemoryMiB };

/** A bucket is shared by every node, so its logins need a key they share too. */
function profilesFor(config: DaemonConfig, artifacts: ArtifactStore | undefined): EncryptedProfileStore {
  const { "profile-dir": dir, "profile-key": key } = config;
  if (!artifacts || !config["artifact-store-s3-bucket"]) return openProfileFolder({ dir, key });
  const masterKey = () => {
    if (key) return parseProfileKey(key, "BELLJAR_PROFILE_KEY");
    throw new ProfileError(
      "key_missing",
      "Logins in a bucket need BELLJAR_PROFILE_KEY, the same on every node",
    );
  };
  return new EncryptedProfileStore({ masterKey, storage: artifactProfiles(artifacts) });
}

function daemonOptions(config: DaemonConfig): DaemonOptions {
  const { "router-service-token": routerToken, "admin-token": adminToken } = config;
  const artifacts = openArtifacts(config);
  return {
    nodeId: config["node-id"],
    hostname: config.host,
    port: config.port,
    local: {
      maxConcurrent: config["max-concurrent"],
      warmPoolSize: config["warm-pool"],
      executablePath: config["chrome-path"],
      extraChromeArgs: config["chrome-arg"],
    },
    firecracker: config.backend === "firecracker" ? firecrackerOptions(config) : undefined,
    admission: admissionFor(config),
    asyncReap: config["async-reap"],
    isJournalShared: config["owner-dir"] !== undefined,
    caBundlePem: readCaBundle(config["ca-bundle"]),
    apiKeys: [
      {
        keyId: "default",
        key: apiKeyFor(config),
        principalId: config.principal,
        allowAnyLoopback: config["allow-loopback-egress"],
      },
    ],
    // A router's tenants never reach this machine's own services, whatever the API key may do.
    routerServiceTokens: routerToken ? [{ token: routerToken }] : [],
    capacityReaderKeys: config["capacity-key"] ? [config["capacity-key"]] : [],
    adminTokens: adminToken ? [adminToken] : [],
    journalDb: config["journal-db"],
    auditDb: config["audit-db"],
    controlDb: config["control-db"],
    encryptionKey: encryptionKey(config),
    artifacts,
    profiles: profilesFor(config, artifacts),
  };
}

/** Sessions in processes of their own, each a daemon with this one's options and room for one session. */
async function startOwners(config: DaemonConfig, options: DaemonOptions) {
  const dir = config["owner-dir"];
  const apiKey = options.apiKeys[0]?.key;
  if (!dir || !apiKey) return {};
  // Shared, so that what a session leaves behind can be read when its process is gone.
  const shared = {
    journalDb: join(dir, "journal.sqlite"),
    auditDb: options.auditDb ?? join(dir, "audit.sqlite"),
    controlDb: options.controlDb ?? join(dir, "control.sqlite"),
  };
  const own = {
    "owner-dir": "",
    host: "127.0.0.1",
    port: 0,
    "max-concurrent": 1,
    // Only the one that starts them all can tell how many there may be.
    "max-memory-mib": 0,
    "warm-pool": 0,
    "idle-shutdown-ms": 5_000,
  };
  const databases = {
    "journal-db": shared.journalDb,
    "audit-db": shared.auditDb,
    "control-db": shared.controlDb,
  };
  const owners = new Owners({
    dir,
    command: [
      ...selfCommand(),
      ...process.argv.slice(2),
      ...Object.entries({ ...own, ...databases }).map(([name, value]) => `--${name}=${value}`),
    ],
    env: { ...process.env, BELLJAR_API_KEY: apiKey },
    admission: new HostAdmission(admissionFor(config), config["max-concurrent"]),
    apiKey,
  });
  await owners.adopt();
  return { ...shared, owners };
}

export async function runDaemonMain(argv: readonly string[]): Promise<number> {
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(daemonUsage());
    return 0;
  }
  const done = Promise.withResolvers<void>();
  try {
    const config = parseDaemonOptions(argv);
    const { "idle-shutdown-ms": idleShutdownMs, "locator-file": locator } = config;
    const options = daemonOptions(config);
    const owned = await startOwners(config, options);
    const daemon = startDaemon({ ...options, ...owned, idleShutdownMs, onIdleShutdown: done.resolve });
    await daemon.ready;
    for (const signal of ["SIGTERM", "SIGINT"] as const)
      process.once(signal, () => void daemon.drain().finally(done.resolve));
    const { origin: url, nodeId, bootId } = daemon;
    const where = { url, pid: process.pid, nodeId, bootId };
    const { backend, "async-reap": asyncReap = false } = config;
    if (locator)
      writeAtomicPrivateFile(locator, `${JSON.stringify({ ...where, startedAtMs: Date.now() })}\n`);
    else console.log(JSON.stringify({ event: "daemon_listening", ...where, backend, asyncReap }));
  } catch (error) {
    console.error(error instanceof OptionError ? error.message : `belljar-daemon: ${error}`);
    return 1;
  }
  await done.promise;
  return 0;
}

if (import.meta.main) process.exit(await runDaemonMain(process.argv.slice(2)));
