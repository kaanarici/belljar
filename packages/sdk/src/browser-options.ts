import type * as Contracts from "@belljar/contracts";
import { isLoopbackIp, type LocalLeaseProviderOptions, parseTargetUrl } from "@belljar/engine";
import type { EncryptedProfileStore } from "@belljar/runtime";

/** Default session lease TTL: 5 minutes (300,000 ms). */
export const DEFAULT_SESSION_TTL_MS = 5 * 60_000;

export interface OpenSessionProfileOptions {
  store: EncryptedProfileStore;
  profileId: string;
  allowedOrigins?: readonly string[];
  required?: boolean;
}

export interface OpenSessionOptions extends Contracts.SessionStealthOptions {
  /** Tenant or caller identifier. Required whenever `profile` is provided. */
  principalId?: string;
  capability?: Contracts.ControlCapability;
  renderProfile?: Contracts.RenderProfile;
  /**
   * Shorthand allow-list of origins (e.g. `["https://example.com"]`) or `["*"]` to allow
   * public HTTP/HTTPS internet origins while still blocking private, loopback, link-local,
   * and cloud metadata (`169.254.169.254`) IPs. Omit both `allow` and `egressPolicy` for deny-all
   * (warned once per browser; pass `allow: []` to opt in to deny-all silently).
   */
  allow?: readonly string[];
  /** Skips the one-time deny-all warning when neither `allow` nor `egressPolicy` is passed. */
  quietDenyAllWarning?: boolean;
  egressPolicy?: Contracts.EgressPolicy;
  upstreamProxy?: Contracts.UpstreamProxyConfig;
  /** Session lease lifetime in milliseconds. Defaults to 300,000 ms (5 minutes). */
  ttlMs?: number;
  deadlineMs?: number;
  reusePrincipalSlot?: boolean;
  requestId?: string;
  enableDownloads?: boolean;
  /**
   * Directories `upload` steps may read files from (symlinks resolved). The download directory, once
   * enabled, is always allowed; with neither, every upload is refused. Local sessions only; forks inherit it.
   */
  uploadRoots?: readonly string[];
  profile?: OpenSessionProfileOptions;
}

export interface CreateBrowserOptions extends LocalLeaseProviderOptions {
  /** Custom lease provider. */
  provider?: Contracts.LeaseProvider;
  /** Remote daemon or FleetRouter origin (HTTPS, or literal loopback HTTP). Mutually exclusive with `provider` and local engine knobs. */
  endpoint?: string;
  /** API key for remote daemon or FleetRouter authentication. */
  apiKey?: string;
  /** Optional fetch implementation override for remote transport (standard Web Fetch API). */
  fetch?: typeof globalThis.fetch;
}

export function mergeEgressPolicy(
  allow?: readonly string[],
  base?: Contracts.EgressPolicy,
): Contracts.EgressPolicy {
  if (!allow || allow.length === 0) {
    return base ? { ...base } : {};
  }
  const allowedOrigins = new Set<string>(base?.allowedOrigins ?? []);
  const allowLoopbackOrigins = new Set<string>(base?.allowLoopbackOrigins ?? []);
  let allowPublicInternet = Boolean(base?.allowPublicInternet);

  for (const rawEntry of allow) {
    const entry = rawEntry.trim();
    if (!entry) continue;
    if (entry === "*") {
      allowPublicInternet = true;
      continue;
    }
    const parsed = parseTargetUrl(entry);
    if (parsed && (parsed.hostname === "localhost" || isLoopbackIp(parsed.hostname))) {
      allowLoopbackOrigins.add(parsed.origin);
    } else {
      allowedOrigins.add(parsed ? parsed.origin : entry);
    }
  }

  return {
    ...(base ?? {}),
    ...(allowPublicInternet ? { allowPublicInternet: true } : {}),
    ...(allowedOrigins.size > 0 ? { allowedOrigins: [...allowedOrigins] } : {}),
    ...(allowLoopbackOrigins.size > 0 ? { allowLoopbackOrigins: [...allowLoopbackOrigins] } : {}),
  };
}
