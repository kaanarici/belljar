// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import {
  type BrowserControl,
  type ControlCapability,
  type EgressPolicy,
  type ForkSessionOptions,
  type HostAdmissionSnapshot,
  type HumanizeOptions,
  type LeaseProvider,
  narrowEgressPolicy,
  normalizeSessionStealth,
  type PersonaOptions,
  type PersonaPresetName,
  type PortableSessionState,
  type ReadyResult,
  type RenderProfile,
  type ResolvedPersona,
  type SecretHandle,
  type SecretScopeOptions,
  SecretVaultError,
  type SessionSpec,
  type SessionStealthOptions,
  type StealthOptions,
  type UpstreamProxyConfig,
} from "@belljar/contracts";
import {
  type ChromeBinaryInfo,
  isLoopbackIp,
  LocalLeaseProvider,
  type LocalLeaseProviderOptions,
  parseTargetUrl,
  probeUpstreamProxyGeo,
  resolvePersona,
  SecretVault,
} from "@belljar/engine";
import { type EncryptedProfileStore, type LoadedProfile, RuntimeSession } from "@belljar/runtime";
import { LeaseRefusedError, SessionClosedError } from "./errors.ts";
import {
  RemoteBrowserControl,
  RemoteLeaseProvider,
  UnsupportedRemoteOperationError,
} from "./remote-provider.ts";
import { BrowserSession, type SessionLineage } from "./session.ts";
import { createLocalSessionOps, createRemoteSessionOps, type SessionOpsFacade } from "./session-ops.ts";

/** Default session lease TTL: 5 minutes (300,000 ms). */
export const DEFAULT_SESSION_TTL_MS = 5 * 60_000;

export interface OpenSessionProfileOptions {
  store: EncryptedProfileStore;
  profileId: string;
  allowedOrigins?: readonly string[];
  required?: boolean;
}

export interface OpenSessionOptions extends SessionStealthOptions {
  /** Tenant or caller identifier. Required whenever `profile` is provided. */
  principalId?: string;
  capability?: ControlCapability;
  renderProfile?: RenderProfile;
  /**
   * Shorthand allow-list of origins (e.g. `["https://example.com"]`) or `["*"]` to allow
   * public HTTP/HTTPS internet origins while still blocking private, loopback, link-local,
   * and cloud metadata (`169.254.169.254`) IPs. Omit both `allow` and `egressPolicy` for deny-all
   * (warned once per browser; pass `allow: []` to opt in to deny-all silently).
   */
  allow?: readonly string[];
  /** Skips the one-time deny-all warning when neither `allow` nor `egressPolicy` is passed. */
  quietDenyAllWarning?: boolean;
  egressPolicy?: EgressPolicy;
  upstreamProxy?: UpstreamProxyConfig;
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
  provider?: LeaseProvider;
  /** Remote daemon or FleetRouter origin (HTTPS, or literal loopback HTTP). Mutually exclusive with `provider` and local engine knobs. */
  endpoint?: string;
  /** API key for remote daemon or FleetRouter authentication. */
  apiKey?: string;
  /** Optional fetch implementation override for remote transport (standard Web Fetch API). */
  fetch?: typeof globalThis.fetch;
}

function mergeEgressPolicy(allow?: readonly string[], base?: EgressPolicy): EgressPolicy {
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

interface CapturedState {
  state: PortableSessionState;
  tabUrls: string[];
}

interface SessionOrigin {
  capability: ControlCapability;
  uploadRoots?: readonly string[];
  humanize?: boolean | HumanizeOptions;
  persona?: ResolvedPersona;
  forkMetadata?: SessionLineage["forkMetadata"];
}

const isNavigable = (url: string): boolean => /^https?:\/\//i.test(url);

const browserClosed = (): SessionClosedError =>
  new SessionClosedError("pool_shutdown", "BelljarBrowser instance is closed");

export class BelljarBrowser {
  readonly provider: LeaseProvider;
  private readonly localProvider: LocalLeaseProvider | null;
  private readonly ownsProvider: boolean;
  private readonly defaultRenderProfile: RenderProfile;
  private readonly defaultUpstreamProxy?: UpstreamProxyConfig;
  private readonly openSessions = new Set<BrowserSession>();
  private closed = false;
  #closePromise: Promise<void> | null = null;
  #denyAllWarned = false;
  readonly #secretVault: SecretVault;
  /** False when nothing on the egress path scans with `#secretVault`, so secrets must be refused. */
  readonly #secretTripwireWired: boolean;

  constructor(options: CreateBrowserOptions = {}) {
    this.#secretVault = options.secretVault ?? new SecretVault();
    this.#secretTripwireWired =
      options.endpoint === undefined || options.endpoint.trim().length === 0
        ? !options.provider || options.secretVault !== undefined
        : false;
    this.defaultRenderProfile = options.defaultRenderProfile ?? {
      mode: "headless-new",
      viewport: { width: 1280, height: 720 },
      locale: "en-US",
    };
    this.defaultUpstreamProxy = options.upstreamProxy;

    const remoteEndpoint =
      typeof options.endpoint === "string" && options.endpoint.trim().length > 0
        ? options.endpoint
        : undefined;
    if (remoteEndpoint !== undefined) {
      if (options.provider) {
        throw new Error("createBrowser({ endpoint }) cannot be combined with a custom provider");
      }
      const forbiddenLocalKnobs: Array<keyof LocalLeaseProviderOptions> = [
        "executablePath",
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
        "handleSignals",
        "secretVault",
        "onExfilAttempt",
      ];
      for (const knob of forbiddenLocalKnobs) {
        if (options[knob] !== undefined) {
          throw new Error(
            `createBrowser({ endpoint }) cannot be combined with local engine option "${knob}"`,
          );
        }
      }
      if (!options.apiKey || options.apiKey.trim().length === 0) {
        throw new Error("createBrowser({ endpoint }) requires apiKey");
      }
      this.provider = new RemoteLeaseProvider({
        endpoint: remoteEndpoint,
        apiKey: options.apiKey,
        ...(options.fetch ? { fetch: options.fetch } : {}),
      });
      this.localProvider = null;
      this.ownsProvider = true;
    } else if (options.provider) {
      this.provider = options.provider;
      this.localProvider = options.provider instanceof LocalLeaseProvider ? options.provider : null;
      this.ownsProvider = false;
    } else {
      const local = new LocalLeaseProvider({
        ...options,
        defaultRenderProfile: this.defaultRenderProfile,
        secretVault: this.#secretVault,
      });
      this.provider = local;
      this.localProvider = local;
      this.ownsProvider = true;
    }
  }

  get engineInfo(): ChromeBinaryInfo | null {
    return this.localProvider?.engineInfo ?? null;
  }

  get warmCount(): number {
    return this.localProvider?.warmCount ?? 0;
  }

  get liveTrackedPids(): number[] {
    return this.localProvider?.liveTrackedPids ?? [];
  }

  getAdmissionSnapshot(): HostAdmissionSnapshot | null {
    return this.localProvider?.getAdmissionSnapshot() ?? null;
  }

  /**
   * Registers an origin-scoped secret handle for `act({ op: "fill", secret })` and outbound exfil checks.
   * Refused (`SecretVaultError`) when the tripwire cannot run: remote sessions, and custom providers unless
   * `createBrowser({ secretVault })` was passed the same vault the provider scans with.
   */
  registerSecret(name: string, value: string, options: SecretScopeOptions): SecretHandle {
    if (!this.#secretTripwireWired) {
      throw new SecretVaultError(
        "tripwire_unavailable",
        "secret handles need the exfiltration tripwire: use the built-in local provider, or pass the provider's vault as createBrowser({ secretVault })",
      );
    }
    return this.#secretVault.register(name, value, options);
  }

  deleteSecret(name: string): boolean {
    return this.#secretVault.delete(name);
  }

  listSecrets(): SecretHandle[] {
    return this.#secretVault.list();
  }

  async warmup(count?: number, profile: RenderProfile = this.defaultRenderProfile): Promise<void> {
    if (!this.localProvider) return;
    await this.localProvider.warmup(profile, count);
  }

  async open(options: OpenSessionOptions = {}): Promise<BrowserSession> {
    if (this.closed) {
      throw browserClosed();
    }

    if (options.profile && (!options.principalId || options.principalId.trim().length === 0)) {
      throw new Error(
        "open({ profile }) requires an explicit principalId so encrypted profiles can be reloaded across sessions",
      );
    }

    if (options.uploadRoots && this.provider instanceof RemoteLeaseProvider) {
      throw new UnsupportedRemoteOperationError("open({ uploadRoots })");
    }
    if (!this.#denyAllWarned && !options.allow && !options.egressPolicy && !options.quietDenyAllWarning) {
      this.#denyAllWarned = true;
      console.warn(
        '[belljar] open() has no allow-list; goto() will be refused. Pass allow: ["https://site"] or ["*"] ' +
          "(or allow: [] to keep deny-all and silence this warning).",
      );
    }

    const { persona: personaInput, humanize: effectiveHumanize } = normalizeSessionStealth(options);
    const isRemote = this.provider instanceof RemoteLeaseProvider;
    const effectiveUpstreamProxy = options.upstreamProxy ?? this.defaultUpstreamProxy;

    let resolvedPersona: ResolvedPersona | undefined;
    let effectiveRenderProfile: RenderProfile | undefined = options.renderProfile;
    if (!isRemote && personaInput !== undefined) {
      const mode = options.renderProfile?.mode ?? this.defaultRenderProfile.mode;
      let personaProxy = effectiveUpstreamProxy;
      if (personaProxy?.probeGeo) {
        const probed = await probeUpstreamProxyGeo(personaProxy);
        if (probed.geo || probed.timeZone || probed.locale) {
          personaProxy = {
            ...personaProxy,
            ...(probed.geo && !personaProxy.geo ? { geo: probed.geo } : {}),
            ...(probed.timeZone && !personaProxy.timeZone ? { timeZone: probed.timeZone } : {}),
            ...(probed.locale && !personaProxy.locale ? { locale: probed.locale } : {}),
          };
        }
      }
      const resolved = resolvePersona(personaInput, {
        mode,
        ...(personaProxy ? { upstreamProxy: personaProxy } : {}),
      });
      effectiveRenderProfile = options.renderProfile
        ? { ...resolved.renderProfile, ...options.renderProfile }
        : resolved.renderProfile;
      resolvedPersona =
        effectiveRenderProfile === resolved.renderProfile
          ? resolved
          : { ...resolved, renderProfile: effectiveRenderProfile };
    }

    const spec = this.#spec({
      ...(options.principalId?.trim() ? { principalId: options.principalId.trim() } : {}),
      egressPolicy: mergeEgressPolicy(options.allow, options.egressPolicy),
      ...(effectiveRenderProfile ? { renderProfile: effectiveRenderProfile } : {}),
      explicitRenderProfile: options.renderProfile !== undefined,
      ...(personaInput !== undefined ? { persona: personaInput } : {}),
      ...(options.stealth !== undefined ? { stealth: options.stealth } : {}),
      ...(effectiveHumanize !== undefined ? { humanize: effectiveHumanize } : {}),
      ...(options.upstreamProxy ? { upstreamProxy: options.upstreamProxy } : {}),
      ...(options.ttlMs !== undefined ? { ttlMs: options.ttlMs } : {}),
      ...(options.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {}),
      ...(options.reusePrincipalSlot !== undefined ? { reusePrincipalSlot: options.reusePrincipalSlot } : {}),
    });

    // Decrypt and authenticate tenant profile BEFORE allocating a browser slot so cross-tenant
    // / tampered-AAD / expired / revoked profiles fail closed with zero Chrome launch overhead.
    let loadedProfile: LoadedProfile | null = null;
    if (options.profile) {
      loadedProfile = options.profile.store.load({
        principalId: spec.principalId,
        profileId: options.profile.profileId,
        ...(options.profile.allowedOrigins ? { allowedOrigins: options.profile.allowedOrigins } : {}),
      });
      if (options.profile.required && !loadedProfile) {
        throw new Error(
          `Required encrypted profile "${options.profile.profileId}" not found for principal "${spec.principalId}"`,
        );
      }
    }

    return this.#launch(
      spec,
      options.requestId ?? randomUUID(),
      {
        capability: options.capability ?? "full",
        ...(options.uploadRoots ? { uploadRoots: [...options.uploadRoots] } : {}),
        ...(effectiveHumanize !== undefined ? { humanize: effectiveHumanize } : {}),
        ...(resolvedPersona ? { persona: resolvedPersona } : {}),
      },
      {
        ...(options.enableDownloads ? { enableDownloads: true } : {}),
        ...(loadedProfile ? { loadedProfile } : {}),
      },
    );
  }

  #spec(fields: {
    principalId?: string;
    egressPolicy: EgressPolicy;
    renderProfile?: RenderProfile;
    explicitRenderProfile?: boolean;
    persona?: PersonaPresetName | PersonaOptions;
    stealth?: boolean | StealthOptions;
    humanize?: boolean | HumanizeOptions;
    upstreamProxy?: UpstreamProxyConfig;
    ttlMs?: number;
    deadlineMs?: number;
    reusePrincipalSlot?: boolean;
  }): SessionSpec {
    return {
      principalId: fields.principalId ?? `principal-${randomUUID().slice(0, 8)}`,
      engineDigest: this.localProvider?.engineInfo.digest ?? "external",
      renderProfile: fields.renderProfile ?? this.defaultRenderProfile,
      ...(fields.explicitRenderProfile !== undefined
        ? { explicitRenderProfile: fields.explicitRenderProfile }
        : {}),
      ...(fields.persona !== undefined ? { persona: fields.persona } : {}),
      ...(fields.stealth !== undefined ? { stealth: fields.stealth } : {}),
      ...(fields.humanize !== undefined ? { humanize: fields.humanize } : {}),
      egressPolicy: fields.egressPolicy,
      ...(fields.upstreamProxy ? { upstreamProxy: fields.upstreamProxy } : {}),
      deadlineMs: fields.deadlineMs ?? Date.now() + (fields.ttlMs ?? DEFAULT_SESSION_TTL_MS),
      ...(fields.reusePrincipalSlot !== undefined ? { reusePrincipalSlot: fields.reusePrincipalSlot } : {}),
    };
  }

  async #launch(
    spec: SessionSpec,
    requestId: string,
    origin: SessionOrigin,
    extras: { enableDownloads?: boolean; loadedProfile?: LoadedProfile } = {},
  ): Promise<BrowserSession> {
    if (this.closed) throw browserClosed();
    const acquired = await this.provider.acquire(spec, requestId, spec.deadlineMs);
    if (!acquired.ok) {
      throw new LeaseRefusedError(acquired);
    }
    let ready: ReadyResult;
    try {
      ready = await this.provider.ready(acquired);
    } catch (error) {
      await this.provider.end(acquired.leaseId, acquired.generation, "engine_crash").catch(() => {});
      throw error;
    }
    return this.#adopt(ready, spec, origin, extras);
  }

  /** Wraps a ready lease in a `BrowserSession`; ends the lease if attaching fails. */
  async #adopt(
    { lease, receipt, controlToken }: ReadyResult,
    spec: SessionSpec,
    origin: SessionOrigin,
    extras: { enableDownloads?: boolean; loadedProfile?: LoadedProfile } = {},
  ): Promise<BrowserSession> {
    let control: BrowserControl | undefined;
    let runtime: SessionOpsFacade | undefined;
    try {
      control = await this.provider.openControl(lease, origin.capability, { token: controlToken.token });
      runtime =
        control instanceof RemoteBrowserControl
          ? createRemoteSessionOps(control)
          : createLocalSessionOps(
              new RuntimeSession(control, {
                secretVault: this.#secretVault,
                principalId: spec.principalId,
                ...(origin.uploadRoots ? { uploadRoots: origin.uploadRoots } : {}),
                ...(origin.humanize !== undefined ? { humanize: origin.humanize } : {}),
              }),
            );
      if (extras.enableDownloads) {
        await runtime.enableDownloads();
      }
      if (extras.loadedProfile) {
        await runtime.restoreProfileData(
          extras.loadedProfile.data,
          extras.loadedProfile.metadata.allowedOrigins,
        );
      }

      const remoteStealth =
        this.provider instanceof RemoteLeaseProvider
          ? this.provider.getResolvedStealth(lease.leaseId)
          : undefined;
      const effectivePersona = remoteStealth?.persona ?? origin.persona;
      const effectiveHumanize = remoteStealth?.humanize ?? origin.humanize;
      const nextOrigin: SessionOrigin = {
        ...origin,
        ...(effectivePersona ? { persona: effectivePersona } : {}),
        ...(effectiveHumanize !== undefined ? { humanize: effectiveHumanize } : {}),
      };

      const session = new BrowserSession({
        lease,
        readiness: receipt,
        controlToken,
        control,
        runtime,
        provider: this.provider,
        ...(effectivePersona ? { persona: effectivePersona } : {}),
        ...(effectiveHumanize !== undefined ? { humanize: effectiveHumanize } : {}),
        ...(extras.loadedProfile ? { profileVersion: extras.loadedProfile.metadata.version } : {}),
        lineage: {
          ...(origin.forkMetadata ? { forkMetadata: origin.forkMetadata } : {}),
          egressPolicy: spec.egressPolicy,
          fork: (parent, count, options) => this.#fork(parent, spec, nextOrigin, count, options),
        },
        onClosed: () => {
          this.openSessions.delete(session);
        },
      });
      this.openSessions.add(session);
      return session;
    } catch (error) {
      if (runtime) {
        await runtime.close().catch(() => {});
      } else if (control) {
        await control.close().catch(() => {});
      }
      await this.provider.end(lease.leaseId, lease.generation, "engine_crash").catch(() => {});
      throw error;
    }
  }

  async #fork(
    parent: BrowserSession,
    parentSpec: SessionSpec,
    { capability, uploadRoots, humanize, persona }: SessionOrigin,
    count: number,
    options: ForkSessionOptions,
  ): Promise<BrowserSession[]> {
    const spec = this.#spec({
      principalId: parentSpec.principalId,
      egressPolicy: narrowEgressPolicy(parentSpec.egressPolicy, options.egressPolicy),
      renderProfile: parentSpec.renderProfile,
      ...(parentSpec.explicitRenderProfile !== undefined
        ? { explicitRenderProfile: parentSpec.explicitRenderProfile }
        : {}),
      ...(parentSpec.persona !== undefined ? { persona: parentSpec.persona } : {}),
      ...(parentSpec.stealth !== undefined ? { stealth: parentSpec.stealth } : {}),
      ...(parentSpec.humanize !== undefined ? { humanize: parentSpec.humanize } : {}),
      ...(parentSpec.upstreamProxy ? { upstreamProxy: parentSpec.upstreamProxy } : {}),
      ...(options.ttlMs !== undefined ? { ttlMs: options.ttlMs } : {}),
    });
    const origin: SessionOrigin = {
      capability,
      ...(uploadRoots ? { uploadRoots } : {}),
      ...(humanize !== undefined ? { humanize } : {}),
      ...(persona ? { persona } : {}),
      forkMetadata: { parentLeaseId: parent.lease.leaseId, forkedAtMs: Date.now() },
    };
    const captured = await this.#capture(parent);
    return this.#allOrNothing(
      Array.from({ length: count }, async () =>
        this.#hydrate(await this.#launch(spec, randomUUID(), origin), captured),
      ),
    );
  }

  async #capture(session: BrowserSession): Promise<CapturedState> {
    const [state, tabs] = await Promise.all([session.handoff().exportState(), session.tabs()]);
    return { state, tabUrls: tabs.filter((t) => !t.active && isNavigable(t.url)).map((t) => t.url) };
  }

  /** Replays captured cookies, storage, and tabs into a fresh session; closes it on failure. */
  async #hydrate(session: BrowserSession, { state, tabUrls }: CapturedState): Promise<BrowserSession> {
    try {
      const handoff = session.handoff();
      const hasStorage =
        Object.keys(state.localStorage).length +
          Object.keys(state.sessionStorage).length +
          (state.indexedDb?.length ?? 0) >
        0;
      if (state.cookies.length > 0) {
        await handoff.importState({ ...state, localStorage: {}, sessionStorage: {}, indexedDb: [] });
      }
      if (isNavigable(state.url)) {
        const documentUrl = state.url.split("#", 1)[0] ?? state.url;
        await session.goto(documentUrl);
        if (hasStorage) {
          await handoff.importState({ ...state, cookies: [] });
          // Reload so page scripts observe the restored storage on first run.
          await session.goto(documentUrl);
        }
        // A fragment-only hop is same-document and never fires `load`.
        if (documentUrl !== state.url) await session.goto(state.url, { waitUntil: "commit" });
      }
      if (tabUrls.length > 0) {
        const home = (await session.tabs()).find((t) => t.active);
        for (const url of tabUrls) await session.newTab(url);
        if (home) await session.switchTab(home.targetId);
      }
      return session;
    } catch (error) {
      await session.close("engine_crash").catch(() => {});
      throw error;
    }
  }

  /** Resolves every session or closes the ones that opened and rethrows the first failure. */
  async #allOrNothing(pending: Promise<BrowserSession>[]): Promise<BrowserSession[]> {
    const settled = await Promise.allSettled(pending);
    const opened = settled.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
    const failure = settled.find((r) => r.status === "rejected");
    if (failure) {
      await Promise.allSettled(opened.map((s) => s.close("client_ended")));
      throw failure.reason;
    }
    return opened;
  }

  close(): Promise<void> {
    if (this.#closePromise) return this.#closePromise;
    this.closed = true;
    this.#closePromise = this.performClose();
    return this.#closePromise;
  }

  private async performClose(): Promise<void> {
    const sessions = [...this.openSessions];
    this.openSessions.clear();
    await Promise.allSettled(sessions.map((s) => s.close("pool_shutdown")));
    if (this.ownsProvider && this.localProvider) {
      await this.localProvider.close();
    }
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }
}

export function createBrowser(options?: CreateBrowserOptions): BelljarBrowser {
  return new BelljarBrowser(options);
}
