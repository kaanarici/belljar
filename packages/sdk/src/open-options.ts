// SPDX-License-Identifier: Apache-2.0
import type * as Contracts from "@belljar/contracts";
import { isLoopbackHost, tooLong } from "@belljar/contracts";
import { type LocalLeaseProviderOptions, parseTargetUrl, type StoredSecret } from "@belljar/engine";
import type { LoadedProfile, SessionRender } from "@belljar/runtime";
import { UnsupportedRemoteOperationError } from "./remote-http.ts";

/** Default session lease TTL: 5 minutes (300,000 ms). */
export const DEFAULT_SESSION_TTL_MS = 5 * 60_000;

/** Checked before anything starts. Every server holds the same limit, or a lower one of its own. */
export function endsAt(ttlMs = DEFAULT_SESSION_TTL_MS, deadlineMs?: number): number {
  const why = tooLong(deadlineMs === undefined ? ttlMs : deadlineMs - Date.now());
  if (why) throw new RangeError(why);
  return deadlineMs ?? Date.now() + ttlMs;
}

export interface OpenSessionOptions extends Contracts.SessionStealthOptions {
  /** Whose session and saved logins these are, on this machine. A server goes by the API key instead. */
  principalId?: string;
  capability?: Contracts.ControlCapability;
  renderProfile?: Contracts.RenderProfile;
  /**
   * Chrome's built-in PDF viewer (default `true`). `false` downloads `application/pdf` navigations instead.
   * Shorthand for `renderProfile.enablePdfViewer`, which it overrides.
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
  /**
   * A name for a saved login, such as `"acct"`. The session starts with its cookies and storage, or empty the first
   * time: `session.profile.isNew` says which. `session.saveProfile()` saves it. It is kept encrypted, in
   * `~/.belljar/profiles` on this machine and by the server otherwise.
   */
  profile?: string;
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
export interface SessionSpec extends Omit<OpenSessionOptions, "allow"> {
  principalId: string;
  egressPolicy: Contracts.EgressPolicy;
  deadlineMs: number;
  /** The caller named the moment, so waiting for a browser uses up the session's own time. */
  isDeadlineFixed?: boolean;
  /** What was saved under `profile`, on this machine. */
  loaded?: LoadedProfile;
  /** How the parent's browser looked. */
  render?: SessionRender;
  /** The parent's secrets here. */
  secrets?: readonly StoredSecret[];
  /** The parent on a server, which copies them itself: they are not told to anyone, also not to us. */
  secretsOf?: string;
}

export interface CreateBrowserOptions extends LocalLeaseProviderOptions {
  /**
   * A daemon's or router's address: HTTPS, or HTTP on this machine. Not together with local engine options.
   * Default: `BELLJAR_ENDPOINT`, and without one Chrome runs here. `""` runs it here whatever that says.
   */
  endpoint?: string;
  /** Default: `BELLJAR_API_KEY`. */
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
  "onExfilAttempt",
];

/** Where the server is, or undefined for Chrome on this machine. Throws on options a server decides for itself. */
export function serverOf(
  options: CreateBrowserOptions,
): { endpoint: string; apiKey: string; fetch?: typeof fetch } | undefined {
  const endpoint = (options.endpoint ?? process.env.BELLJAR_ENDPOINT)?.trim();
  if (!endpoint) return undefined;
  const isNamed = options.endpoint !== undefined;
  for (const option of LOCAL_ONLY)
    if (options[option] !== undefined)
      throw new Error(
        isNamed
          ? `createBrowser({ endpoint }) cannot be combined with local engine option "${option}"`
          : `BELLJAR_ENDPOINT is set, so the browser runs on ${endpoint}, which decides "${option}" itself. Leave it out, unset BELLJAR_ENDPOINT, or pass endpoint: "" to run Chrome here`,
      );
  const apiKey = (options.apiKey ?? process.env.BELLJAR_API_KEY)?.trim();
  if (!apiKey) throw new Error(`${endpoint} needs a key: set BELLJAR_API_KEY or pass apiKey`);
  return { endpoint, apiKey, fetch: options.fetch };
}

/** Throws on what would be left out of the request, so that no session claims to have it. */
export function assertRemoteSession({ upstreamProxy, egressPolicy = {} }: OpenSessionOptions) {
  const { allowedHosts, allowPrivateIps, spkiPins } = egressPolicy;
  const policy = { allowedHosts, allowPrivateIps, spkiPins };
  if (upstreamProxy) throw new UnsupportedRemoteOperationError("open({ upstreamProxy })");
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
