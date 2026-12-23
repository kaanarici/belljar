// SPDX-License-Identifier: Apache-2.0
import type * as Contracts from "@belljar/contracts";
import { isLoopbackHost, tooLong } from "@belljar/contracts";
import { type LocalLeaseProviderOptions, parseTargetUrl } from "@belljar/engine";
import type { EncryptedProfileStore, LoadedProfile, SessionRender } from "@belljar/runtime";
import { UnsupportedRemoteOperationError } from "./remote-http.ts";

/** Default session lease TTL: 5 minutes (300,000 ms). */
export const DEFAULT_SESSION_TTL_MS = 5 * 60_000;

/** Checked before anything starts. Every server holds the same limit, or a lower one of its own. */
export function endsAt(ttlMs = DEFAULT_SESSION_TTL_MS, deadlineMs?: number): number {
  const why = tooLong(deadlineMs === undefined ? ttlMs : deadlineMs - Date.now());
  if (why) throw new RangeError(why);
  return deadlineMs ?? Date.now() + ttlMs;
}

/** A login in a store of yours. Local sessions only. */
export interface OpenSessionProfileOptions {
  store: EncryptedProfileStore;
  profileId: string;
  allowedOrigins?: readonly string[];
  required?: boolean;
}

/** A login the server keeps for your API key's tenant. Remote sessions only: without it, nothing opens. */
export interface ServerProfileOptions {
  store?: undefined;
  profileId: string;
  /** Must be the origins it was saved for. */
  allowedOrigins?: readonly string[];
}

export interface OpenSessionOptions extends Contracts.SessionStealthOptions {
  /** Tenant or caller identifier. Required with a `profile` from a store. A server goes by the API key instead. */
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
   * How long the session may last: 5 minutes unless you say, and at most 24 hours. It ends sooner once nobody has
   * used it for 30 minutes. A call, a driver, somebody watching a live view and an open review count as use.
   */
  ttlMs?: number;
  /**
   * How long to keep asking for a browser when every one is busy. The session's `ttlMs` starts once it has one.
   * A request already sent is still awaited, because it may come back with a browser.
   * Default 0: a full server throws `LeaseRefusedError` at once.
   */
  waitMs?: number;
  deadlineMs?: number;
  requestId?: string;
  enableDownloads?: boolean;
  /**
   * Directories `upload` steps may read files from (symlinks resolved). The download directory, once
   * enabled, is always allowed; with neither, every upload is refused. Local sessions only; forks inherit it.
   */
  uploadRoots?: readonly string[];
  profile?: OpenSessionProfileOptions | ServerProfileOptions;
  /** Remote only: stage this persistent workspace's files in the lease's uploads dir before it is ready. */
  workspaceId?: string;
  /** Searchable metadata for remote sessions. */
  labels?: Record<string, string>;
  /**
   * Local only: confined MV3 extensions as unpacked directory paths, `.zip` paths, or `.zip` bytes. Each is
   * validated and staged as a private snapshot that is removed when the session (and its forks) close.
   */
  extensions?: readonly (string | Uint8Array)[];
  /** Remote only: extensions uploaded with `browser.extensions.upload`. */
  extensionIds?: readonly string[];
}

/** `open()` options with the gaps filled. A fork opens with its parent's. */
export interface SessionSpec extends Omit<OpenSessionOptions, "profile" | "allow"> {
  principalId: string;
  egressPolicy: Contracts.EgressPolicy;
  deadlineMs: number;
  /** The caller named the moment, so waiting for a browser uses up the session's own time. */
  isDeadlineFixed?: boolean;
  profile?: LoadedProfile;
  serverProfile?: ServerProfileOptions;
  /** How the parent's browser looked. */
  render?: SessionRender;
}

export interface CreateBrowserOptions extends LocalLeaseProviderOptions {
  /** A daemon's or router's address: HTTPS, or HTTP on this machine. Not together with local engine options. */
  endpoint?: string;
  apiKey?: string;
  /** Remote only: used for every request instead of the global one. */
  fetch?: typeof globalThis.fetch;
}

const LOCAL_ONLY: readonly (keyof CreateBrowserOptions)[] = [
  "executablePath",
  "warmPoolSize",
  "maxConcurrent",
  "defaultSpkiPins",
  "graphicsMode",
  "displayMode",
  "extraChromeArgs",
  "slotStartupTimeoutMs",
  "admission",
  "upstreamProxy",
  "caBundlePem",
  "secretVault",
  "onExfilAttempt",
];

/** Throws on options that a server decides for itself, and without a key. */
export function assertRemoteOptions(options: CreateBrowserOptions): void {
  for (const option of LOCAL_ONLY)
    if (options[option] !== undefined)
      throw new Error(`createBrowser({ endpoint }) cannot be combined with local engine option "${option}"`);
  if (!options.apiKey?.trim()) throw new Error("createBrowser({ endpoint }) requires apiKey");
}

/** Throws on what would be left out of the request, so that no session claims to have it. */
export function assertRemoteSession({
  uploadRoots,
  upstreamProxy,
  profile,
  egressPolicy = {},
}: OpenSessionOptions) {
  const { allowedHosts, allowPrivateIps, spkiPins } = egressPolicy;
  const local = { uploadRoots, upstreamProxy, "profile.store": profile?.store };
  const policy = { allowedHosts, allowPrivateIps, spkiPins };
  for (const [name, value] of Object.entries(local))
    if (value) throw new UnsupportedRemoteOperationError(`open({ ${name} })`);
  for (const [name, value] of Object.entries(policy))
    if (value) throw new UnsupportedRemoteOperationError(`open({ egressPolicy: { ${name} } })`);
}

/** `allow` entries as egress policy: `"*"` is the public internet, and this machine has to be named. */
export function mergeEgressPolicy(
  allow: readonly string[] = [],
  base: Contracts.EgressPolicy = {},
): Contracts.EgressPolicy {
  const entries = allow.map((entry) => entry.trim()).filter(Boolean);
  const origins = entries
    .filter((entry) => entry !== "*")
    .map((entry) => {
      const url = parseTargetUrl(entry);
      return { origin: url?.origin ?? entry, isLoopback: url !== null && isLoopbackHost(url.hostname) };
    });
  const merged = (isLoopback: boolean, listed: readonly string[] = []) => [
    ...new Set([
      ...listed,
      ...origins.filter((entry) => entry.isLoopback === isLoopback).map(({ origin }) => origin),
    ]),
  ];
  return {
    ...base,
    allowPublicInternet: base.allowPublicInternet || entries.includes("*") || undefined,
    allowedOrigins: merged(false, base.allowedOrigins),
    allowLoopbackOrigins: merged(true, base.allowLoopbackOrigins),
  };
}
