// SPDX-License-Identifier: Apache-2.0
import { parseArgs } from "node:util";
import { ArtifactCli, type ArtifactStoreSettings } from "@belljar/contracts";
import { AuditCli, type AuditSettings } from "@belljar/contracts/audit";
import { ControlStoreCli, type ControlStoreSettings } from "@belljar/contracts/control-store";
import { type EngineSlotConfig, isValidEngineDigest, isValidEngineLabel } from "@belljar/contracts/stealth";
import { assertSafeChromeExtraArgs } from "@belljar/engine";
import type { FirecrackerEgressTransport } from "@belljar/sandbox";
import { type ProfileDir, resolveProfileDir } from "./profile-dir.ts";

const {
  OPTIONS: ARTIFACT_STORE_OPTIONS,
  USAGE: ARTIFACT_STORE_USAGE,
  readSettings: readArtifactStoreSettings,
  refuseSecretArgv: refuseArtifactSecretArgv,
} = ArtifactCli;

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
  /** PEM file of extra trusted roots for local leases and `POST /v1/fetch`. */
  caBundlePath?: string;
  /** Custom/patched Chromium engine slot (`--chrome-path`, `--chrome-digest`, `--engine-label`, ...). */
  engineSlot?: EngineSlotConfig;
  /** Run each local session in its own owner process under this private directory (survives agent restarts). */
  ownerDir?: string;
  /** Internal: run as the owner process for this slot. */
  ownerSlot?: string;
  publicOrigin?: string;
  /** Non-secret `--artifact-store-*` settings; credentials are read from files/env at startup. */
  artifactStore: ArtifactStoreSettings;
  /** Where saved logins and their key live. */
  profiles: ProfileDir;
  /** Non-secret `--audit-*` settings; the SIEM secret is read from its file or env at startup. */
  audit: AuditSettings;
  /** Non-secret `--control-*` settings; the encryption key is read from its file or env at startup. */
  controlStore: ControlStoreSettings;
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
    "  --owner-dir <dir>                  Hold each local session in an owner process that outlives the daemon;",
    "                                     a daemon started on the same dir adopts its sessions (local backend)",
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
    "  --ca-bundle <path>                 PEM roots trusted by local leases and /v1/fetch (env: BELLJAR_CA_BUNDLE)",
    "  --chrome-path <path>               Chrome or patched Chromium executable (env: BELLJAR_CHROME_PATH)",
    "  --chrome-digest <sha256:hex>       Refuse to start unless the binary matches (env: BELLJAR_CHROME_DIGEST)",
    "  --engine-label <label>             Fleet routing label for this engine (env: BELLJAR_ENGINE_LABEL)",
    "  --chrome-arg=<flag>                Extra non-reserved Chrome switch; repeatable",
    "  --engine-native-cross-os           Engine natively spoofs cross-OS personas",
    "                                     (env: BELLJAR_ENGINE_NATIVE_CROSS_OS=1)",
    "  --profile-dir <dir>                Encrypted saved logins; must exist, and be shared by nodes behind one",
    "                                     router (default: ~/.belljar/profiles, created when needed,",
    "                                     env: BELLJAR_PROFILE_DIR)",
    "  --profile-key-file <path>          32-byte key for saved logins; must exist (default:",
    "                                     <profile-dir>/master.key, created by the first save in a folder",
    "                                     that holds none, env: BELLJAR_PROFILE_KEY_FILE)",
    ...ARTIFACT_STORE_USAGE,
    ...AuditCli.USAGE,
    ...ControlStoreCli.USAGE,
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

const DAEMON_OPTIONS = {
  host: { type: "string" },
  port: { type: "string" },
  backend: { type: "string" },
  "node-id": { type: "string" },
  "journal-db": { type: "string" },
  "locator-file": { type: "string" },
  "owner-dir": { type: "string" },
  "owner-slot": { type: "string" },
  "public-origin": { type: "string" },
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
  "profile-dir": { type: "string" },
  "profile-key-file": { type: "string" },
  "ca-bundle": { type: "string" },
  "chrome-path": { type: "string" },
  "chrome-digest": { type: "string" },
  "engine-label": { type: "string" },
  "chrome-arg": { type: "string", multiple: true },
  "engine-native-cross-os": { type: "boolean" },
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
  ...ARTIFACT_STORE_OPTIONS,
  ...AuditCli.OPTIONS,
  ...ControlStoreCli.OPTIONS,
} as const;
function parseFirecrackerArgs(
  str: (key: string) => string | undefined,
  flag: (key: string, envName: string, fallback: boolean) => boolean,
  env: Record<string, string | undefined>,
  warmPoolSize: number,
): { ok: true; config: NonNullable<ParsedDaemonCliConfig["firecracker"]> } | { ok: false; error: string } {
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
  };
}

function parseEngineSlotArgs(
  str: (key: string) => string | undefined,
  chromeArgs: readonly string[],
  nativeCrossOs: boolean,
  env: Record<string, string | undefined>,
): { ok: true; slot?: EngineSlotConfig } | { ok: false; error: string } {
  const executablePath = str("chrome-path") ?? (env.BELLJAR_CHROME_PATH?.trim() || undefined);
  const expectedDigest = str("chrome-digest") ?? (env.BELLJAR_CHROME_DIGEST?.trim() || undefined);
  const label = str("engine-label") ?? (env.BELLJAR_ENGINE_LABEL?.trim() || undefined);
  if (expectedDigest && !isValidEngineDigest(expectedDigest)) {
    return { ok: false, error: `Invalid --chrome-digest: ${expectedDigest} (expected sha256:<64 hex>)` };
  }
  if (label !== undefined && !isValidEngineLabel(label)) {
    return { ok: false, error: `Invalid --engine-label: ${label}` };
  }
  try {
    assertSafeChromeExtraArgs(chromeArgs);
  } catch (error) {
    return {
      ok: false,
      error: `Invalid --chrome-arg: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (!executablePath && !expectedDigest && !label && chromeArgs.length === 0 && !nativeCrossOs) {
    return { ok: true };
  }
  return {
    ok: true,
    slot: {
      ...(executablePath ? { executablePath } : {}),
      ...(expectedDigest ? { expectedDigest } : {}),
      ...(label ? { label } : {}),
      ...(chromeArgs.length > 0 ? { extraArgs: [...chromeArgs] } : {}),
      ...(nativeCrossOs ? { capabilities: { nativeCrossOsPersona: true } } : {}),
    },
  };
}

export function parseDaemonCliArgs(
  argv: readonly string[],
  env: Record<string, string | undefined> = process.env,
): { ok: true; config: ParsedDaemonCliConfig } | { ok: false; error: string } {
  const refused =
    refuseArtifactSecretArgv(argv) ??
    AuditCli.refuseSecretArgv(argv) ??
    ControlStoreCli.refuseSecretArgv(argv);
  if (refused) return { ok: false, error: refused };
  let values: Record<string, string | boolean | string[] | undefined>;
  try {
    const parsed = parseArgs({
      args: [...argv],
      strict: true,
      allowPositionals: false,
      options: DAEMON_OPTIONS,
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
  const ownerDir = str("owner-dir");
  const ownerSlot = str("owner-slot");
  const publicOrigin = str("public-origin");
  if (ownerDir && backendRaw !== "local") {
    return { ok: false, error: "--owner-dir requires --backend local" };
  }
  if (ownerSlot && !(ownerDir && publicOrigin && /^[0-9a-f]{8}$/.test(ownerSlot))) {
    return { ok: false, error: "--owner-slot requires --owner-dir and --public-origin" };
  }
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
  const caBundlePath = str("ca-bundle") ?? (env.BELLJAR_CA_BUNDLE?.trim() || undefined);

  const chromeArgs = Array.isArray(values["chrome-arg"]) ? values["chrome-arg"] : [];
  const nativeCrossOs = flag("engine-native-cross-os", "BELLJAR_ENGINE_NATIVE_CROSS_OS", false);
  const engine = parseEngineSlotArgs(str, chromeArgs, nativeCrossOs, env);
  if (!engine.ok) return engine;
  if (engine.slot && backendRaw !== "local") {
    return {
      ok: false,
      error:
        "Engine slot flags (--chrome-path/--chrome-digest/--engine-label/--chrome-arg/--engine-native-cross-os) require --backend local",
    };
  }
  const fc = parseFirecrackerArgs(str, flag, env, warmPoolSize);
  if (!fc.ok) return fc;
  return {
    ok: true,
    config: {
      host,
      port,
      backend: backendRaw,
      ...(nodeId ? { nodeId } : {}),
      ...(journalDbPath ? { journalDbPath } : {}),
      ...(locatorFile ? { locatorFile } : {}),
      ...(ownerDir ? { ownerDir } : {}),
      ...(ownerSlot ? { ownerSlot } : {}),
      ...(publicOrigin ? { publicOrigin } : {}),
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
      ...(caBundlePath ? { caBundlePath } : {}),
      ...(engine.slot ? { engineSlot: engine.slot } : {}),
      artifactStore: readArtifactStoreSettings(values, env),
      profiles: resolveProfileDir({ dir: str("profile-dir"), keyFile: str("profile-key-file") }, env),
      audit: AuditCli.readSettings(values, env),
      controlStore: ControlStoreCli.readSettings(values, env),
      ...(backendRaw === "firecracker" ? { firecracker: fc.config } : {}),
    },
  };
}
