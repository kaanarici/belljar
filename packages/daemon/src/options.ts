// SPDX-License-Identifier: Apache-2.0
import {
  OptionError,
  type OptionValues,
  readOptions,
  STORAGE_OPTIONS,
  settingsOf,
  usage,
} from "@belljar/contracts";
import { assertSafeChromeExtraArgs } from "@belljar/engine";

const MANY = Number.MAX_SAFE_INTEGER;
const OPTIONS = {
  host: { env: "BELLJAR_DAEMON_HOST", value: "addr", default: "127.0.0.1", help: "Bind host" },
  port: { env: "BELLJAR_DAEMON_PORT", value: "n", range: [0, 65_535], default: 8790, help: "Bind port" },
  backend: {
    env: "BELLJAR_DAEMON_BACKEND",
    value: "local|firecracker",
    oneOf: ["local", "firecracker"],
    default: "local",
    help: "What sessions run in",
  },
  "node-id": { env: "BELLJAR_DAEMON_NODE_ID", value: "id", help: "This daemon's name in a fleet" },
  "journal-db": {
    env: "BELLJAR_DAEMON_JOURNAL_DB",
    value: "path",
    default: ":memory:",
    help: "SQLite file that remembers create requests and how sessions ended",
  },
  "locator-file": { value: "path", help: "Write where this daemon listens to a private JSON file" },
  "owner-dir": {
    value: "dir",
    help: "Run each session in a process of its own that outlives this one; a daemon started on the same directory finds them again",
  },
  "api-key": {
    env: "BELLJAR_API_KEY",
    value: "key",
    isSecret: true,
    help: "API key of direct callers",
  },
  "ephemeral-dev-key": {
    env: "BELLJAR_DAEMON_EPHEMERAL_DEV_KEY",
    help: "Make up an API key for this run and print it to stderr; implied on a terminal",
  },
  "capacity-key": {
    env: "BELLJAR_DAEMON_CAPACITY_KEY",
    value: "key",
    isSecret: true,
    help: "Key that reads /v1/capacity and /v1/lease-ends",
  },
  "router-service-token": {
    env: "BELLJAR_DAEMON_ROUTER_SERVICE_TOKEN",
    value: "token",
    isSecret: true,
    help: "Token of a router that may speak for its tenants",
  },
  "admin-token": {
    env: "BELLJAR_DAEMON_ADMIN_TOKEN",
    value: "token",
    isSecret: true,
    help: "Token for POST /v1/admin/drain",
  },
  principal: {
    env: "BELLJAR_DAEMON_PRINCIPAL",
    value: "id",
    default: "local-user",
    help: "Tenant of the API key",
  },
  "max-concurrent": {
    env: "BELLJAR_DAEMON_MAX_CONCURRENT",
    value: "n",
    range: [1, MANY],
    help: "Most sessions at once (default: as many as the machine has room for)",
  },
  "max-memory-mib": {
    env: "BELLJAR_DAEMON_MAX_MEMORY_MIB",
    value: "n",
    range: [0, MANY],
    help: "Most memory all sessions together may use (default: what the machine or container has); 0 looks at neither memory nor processors, and leaves it to --max-concurrent (then 8)",
  },
  "warm-pool": {
    env: "BELLJAR_DAEMON_WARM_POOL",
    value: "n",
    range: [0, MANY],
    help: "Browsers kept started for the next session (default: one or two while sessions keep coming and the machine has room to spare)",
  },
  "idle-shutdown-ms": { value: "ms", range: [1, MANY], help: "Exit after this long without a session" },
  "allow-loopback-egress": {
    env: "BELLJAR_DAEMON_ALLOW_LOOPBACK_EGRESS",
    help: "Let sessions of the API key ask for services on this machine",
  },
  "async-reap": {
    env: "BELLJAR_DAEMON_ASYNC_REAP",
    help: "Answer DELETE once a session is cut off and take its browser down behind it",
  },
  "ca-bundle": {
    env: "BELLJAR_CA_BUNDLE",
    value: "path",
    help: "PEM roots that sessions and /v1/fetch trust",
  },
  "profile-dir": {
    env: "BELLJAR_PROFILE_DIR",
    value: "dir",
    help: "Encrypted saved logins; must exist, and be shared by nodes behind one router (default: ~/.belljar/profiles, created when needed)",
  },
  "profile-key-file": {
    env: "BELLJAR_PROFILE_KEY_FILE",
    value: "path",
    help: "32-byte key for saved logins; must exist (default: the key in BELLJAR_PROFILE_KEY, or <profile-dir>/master.key, created by the first save in a folder that holds none)",
  },
  "chrome-path": { value: "path", help: "Chrome or Chromium executable (env: BELLJAR_CHROME_PATH)" },
  "chrome-arg": {
    value: "flag",
    isList: true,
    help: "Another Chrome switch, as --chrome-arg=--name; repeatable",
  },
  ...STORAGE_OPTIONS,
  "fc-manifest": { env: "BELLJAR_FC_MANIFEST", value: "path", help: "Signed image manifest" },
  "fc-manifest-key": { env: "BELLJAR_FC_MANIFEST_KEY", value: "path", help: "Ed25519 key it is signed with" },
  "fc-kernel": { env: "BELLJAR_FC_KERNEL", value: "path", help: "Kernel the manifest must name" },
  "fc-rootfs": { env: "BELLJAR_FC_ROOTFS", value: "path", help: "Root filesystem the manifest must name" },
  "fc-binary": { env: "BELLJAR_FC_BINARY", value: "path", help: "Firecracker executable" },
  "fc-warm-pool": {
    env: "BELLJAR_FC_WARM_POOL",
    value: "n",
    range: [0, MANY],
    help: "Virtual machines kept started (default: --warm-pool)",
  },
  "fc-vcpu": { env: "BELLJAR_FC_VCPU", value: "n", range: [1, 32], default: 2, help: "Cores per machine" },
  "fc-mem-mib": {
    env: "BELLJAR_FC_MEM_MIB",
    value: "n",
    range: [768, MANY],
    default: 2048,
    help: "Memory per machine",
  },
  "fc-xvfb": { env: "BELLJAR_FC_XVFB", help: "Run Chrome under Xvfb" },
  "fc-lavapipe": { env: "BELLJAR_FC_LAVAPIPE", help: "Software WebGL" },
  "fc-warm-chrome": {
    env: "BELLJAR_FC_WARM_CHROME",
    help: "Start Chrome in warm machines too (default: when there are any)",
  },
  "fc-prewarm-cache": { env: "BELLJAR_FC_PREWARM_CACHE", help: "Read the images into memory at start" },
  "fc-egress-transport": {
    env: "BELLJAR_FC_EGRESS_TRANSPORT",
    value: "vsock_connect|netns_tap",
    oneOf: ["vsock_connect", "netns_tap"],
    default: "vsock_connect",
    help: "How machines reach the network",
  },
  "fc-netns-allow-ip-only-domain-policy": {
    env: "BELLJAR_FC_NETNS_ALLOW_IP_ONLY_DOMAIN_POLICY",
    help: "Accept that netns_tap checks addresses, not names",
  },
} as const;

export type DaemonConfig = OptionValues<typeof OPTIONS>;
/** Of the variables this daemon reads, what its clients may know. */
export const daemonSettings = (argv: readonly string[]) => settingsOf(OPTIONS, argv, process.env);

export const daemonUsage = (): string =>
  usage(["belljar daemon [options]", "", "Runs browser sessions on this machine."], OPTIONS);

export function parseDaemonOptions(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
): DaemonConfig {
  const config = readOptions(OPTIONS, argv, env);
  const isLocal = config.backend === "local";
  if (config["owner-dir"] && !isLocal) throw new OptionError("--owner-dir requires --backend local");
  if (config["owner-dir"] && (config["router-service-token"] || config["capacity-key"]))
    throw new OptionError(
      "fleet_owners_unsupported: --owner-dir cannot be combined with fleet router credentials (--router-service-token-file, --capacity-key-file, or env equivalents)",
    );
  if (!isLocal && (config["chrome-path"] || config["chrome-arg"].length))
    throw new OptionError("--chrome-path and --chrome-arg require --backend local");
  try {
    assertSafeChromeExtraArgs(config["chrome-arg"]);
  } catch (error) {
    throw new OptionError(`Invalid --chrome-arg: ${(error as Error).message}`);
  }
  return config;
}
