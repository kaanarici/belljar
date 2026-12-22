import * as Contracts from "@belljar/contracts";
import { sessionTooLong } from "@belljar/contracts";
import type { ChallengeEvent, ChallengeSolver, EngineSlotConfig } from "@belljar/contracts/stealth";
import { isLoopbackIp, type LocalLeaseProviderOptions, parseTargetUrl } from "@belljar/engine";
import type { EncryptedProfileStore } from "@belljar/runtime";

/** Default session lease TTL: 5 minutes (300,000 ms). */
export const DEFAULT_SESSION_TTL_MS = 5 * 60_000;

/** The one limit every server holds too, checked before anything starts. */
export function assertSessionTime(ttlMs: number): void {
  const problem = sessionTooLong(ttlMs);
  if (problem) throw new RangeError(problem);
}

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
   * Chrome's built-in PDF viewer (default `true`). `false` downloads `application/pdf` navigations instead,
   * so pair it with `enableDownloads`. Shorthand for `renderProfile.enablePdfViewer`, which it overrides.
   * Pages then see `navigator.pdfViewerEnabled === false` and no plugins, which stock Chrome never reports.
   */
  enablePdfViewer?: boolean;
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
  /**
   * How long the session may last: 5 minutes by default, at most 24 hours. It ends sooner when nobody has used it
   * for 30 minutes. A call, an attached driver, someone watching a live view and an open review count as use.
   */
  ttlMs?: number;
  /**
   * How long to keep asking for a browser when every one is busy. The session's `ttlMs` starts once it has one.
   * A request already sent is still awaited, because it may come back with a browser.
   * Default 0: a full server throws `LeaseRefusedError` at once.
   */
  waitMs?: number;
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
  /** Remote only: stage this persistent workspace's files in the lease's uploads dir before it is ready. */
  workspaceId?: string;
  /** Searchable metadata for remote sessions. */
  labels?: Record<string, string>;
  /**
   * Local only: confined MV3 extensions as unpacked directory paths, `.zip` paths, or `.zip` bytes. Each is
   * validated and staged as a private snapshot that is removed when the session (and its forks) close.
   */
  extensions?: readonly (string | Uint8Array)[];
  /** Uploaded extension ids (`browser.extensions.upload`) to load; remote, or local with `artifactStore`. */
  extensionIds?: readonly string[];
  /** Optional custom engine slot label (`[A-Za-z0-9][A-Za-z0-9._-]{0,63}`) for FleetRouter/daemon affinity. */
  engineLabel?: string;
  /** Optional user-supplied challenge solver adapter overriding the browser default. */
  challengeSolver?: ChallengeSolver;
  /** Optional observer invoked for each typed challenge lifecycle event. */
  onChallengeEvent?: (event: ChallengeEvent) => void;
}

export interface CreateBrowserOptions extends LocalLeaseProviderOptions {
  /** Custom lease provider. */
  provider?: Contracts.LeaseProvider;
  /** Remote daemon or FleetRouter origin (HTTPS, or literal loopback HTTP). Mutually exclusive with `provider` and local engine knobs. */
  endpoint?: string;
  /** API key for remote daemon or FleetRouter authentication. */
  apiKey?: string;
  /** Optional admin bearer token for remote admin routes such as audit log export. */
  adminToken?: string;
  /** Optional fetch implementation override for remote transport (standard Web Fetch API). */
  fetch?: typeof globalThis.fetch;
  /** Local only: where `browser.extensions` stores uploads that `open({ extensionIds })` loads. */
  artifactStore?: Contracts.ArtifactStore;
  /** Local only: custom/patched Chromium engine slot configuration. */
  engine?: EngineSlotConfig;
  /** Optional default user-supplied challenge solver adapter for sessions opened by this browser. */
  challengeSolver?: ChallengeSolver;
  /** Optional default observer invoked for each typed challenge lifecycle event. */
  onChallengeEvent?: (event: ChallengeEvent) => void;
}

const REMOTE_FORBIDDEN_LOCAL_KNOBS: ReadonlyArray<keyof CreateBrowserOptions> = [
  "executablePath",
  "engine",
  "warmPoolSize",
  "maxConcurrent",
  "defaultSpkiPins",
  "graphicsMode",
  "displayMode",
  "extraChromeArgs",
  "controlTokenTtlMs",
  "slotStartupTimeoutMs",
  "admission",
  "upstreamProxy",
  "caBundlePem",
  "handleSignals",
  "secretVault",
  "onExfilAttempt",
  "artifactStore",
];

/** The API key for `createBrowser({ endpoint })`; throws on a custom provider, local engine knobs or no key. */
export function remoteApiKey(options: CreateBrowserOptions): string {
  if (options.provider) {
    throw new Error("createBrowser({ endpoint }) cannot be combined with a custom provider");
  }
  for (const knob of REMOTE_FORBIDDEN_LOCAL_KNOBS) {
    if (options[knob] !== undefined) {
      throw new Error(`createBrowser({ endpoint }) cannot be combined with local engine option "${knob}"`);
    }
  }
  if (!options.apiKey || options.apiKey.trim().length === 0) {
    throw new Error("createBrowser({ endpoint }) requires apiKey");
  }
  return options.apiKey;
}

/**
 * The caller's render profile with `enablePdfViewer` applied. With a persona only `mode` sits under the flag,
 * so the persona keeps its own geometry and locale; a remote create needs `mode` to decode.
 */
export function requestedRenderProfile(
  options: OpenSessionOptions,
  defaults: Contracts.RenderProfile,
): Contracts.RenderProfile | undefined {
  if (options.enablePdfViewer === undefined) return options.renderProfile;
  const hasPersona = Contracts.normalizeSessionStealth(options).persona !== undefined;
  const base = options.renderProfile ?? (hasPersona ? { mode: defaults.mode } : defaults);
  return { ...base, enablePdfViewer: options.enablePdfViewer };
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
