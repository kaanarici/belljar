// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import type * as Contracts from "@belljar/contracts";
import { narrowEgressPolicy, normalizeSessionStealth, SecretVaultError } from "@belljar/contracts";
import type * as Audit from "@belljar/contracts/audit";
import type { ChallengeEvent, ChallengeSolver } from "@belljar/contracts/stealth";
import { type ChromeBinaryInfo, LocalLeaseProvider, SecretVault } from "@belljar/engine";
import type { LoadedProfile } from "@belljar/runtime";
import { type BrowserFetchOptions, executeBrowserFetch } from "./browser-fetch.ts";
import * as BrowserOptions from "./browser-options.ts";
import { LeaseRefusedError, SessionClosedError } from "./errors.ts";
import {
  ExtensionLeaseRegistry,
  prepareOpenExtensions,
  type StagedExtensionSet,
} from "./extension-staging.ts";
import * as Extensions from "./extensions.ts";
import { allOrNothing, capture, hydrate } from "./fork-state.ts";
import * as GraduatedReads from "./graduated-reads.ts";
import { LocalSession } from "./local-session.ts";
import { RemoteAuditClient } from "./remote-audit.ts";
import { RemoteBrowserControl, UnsupportedRemoteOperationError } from "./remote-control.ts";
import { RemoteLeaseProvider } from "./remote-provider.ts";
import { BrowserSession, type SessionLineage } from "./session.ts";
import * as SessionOpen from "./session-open.ts";
import { createRemoteSessionOps, type SessionOpsFacade } from "./session-ops.ts";
import { createSessionSecretBackend } from "./session-secrets.ts";
import type { WebhookDlqQuery } from "./webhooks.ts";

interface SessionOrigin {
  capability: Contracts.ControlCapability;
  uploadRoots?: readonly string[];
  humanize?: boolean | Contracts.HumanizeOptions;
  persona?: Contracts.ResolvedPersona;
  forkMetadata?: SessionLineage["forkMetadata"];
  extensions?: StagedExtensionSet;
  explicitRenderProfile?: boolean;
  challengeSolver?: ChallengeSolver;
  onChallengeEvent?: (event: ChallengeEvent) => void;
}

const browserClosed = (): SessionClosedError =>
  new SessionClosedError("pool_shutdown", "BelljarBrowser instance is closed");

export class BelljarBrowser implements GraduatedReads.GraduatedReadClient {
  readonly provider: Contracts.LeaseProvider;
  private readonly localProvider: LocalLeaseProvider | null;
  private readonly ownsProvider: boolean;
  private readonly defaultRenderProfile: Contracts.RenderProfile;
  private readonly defaultUpstreamProxy?: Contracts.UpstreamProxyConfig;
  private readonly defaultCaBundlePem?: string | readonly string[];
  private readonly openSessions = new Set<BrowserSession>();
  private closed = false;
  #closePromise: Promise<void> | null = null;
  #denyAllWarned = false;
  readonly #secretVault: SecretVault;
  readonly #secretTripwireWired: boolean;
  readonly #extRegistry = new ExtensionLeaseRegistry();
  #localReads: GraduatedReads.LocalGraduatedReads | undefined;
  readonly #audit: RemoteAuditClient | null = null;
  readonly #defaultChallengeSolver?: ChallengeSolver;
  readonly #defaultOnChallengeEvent?: (event: ChallengeEvent) => void;
  /** Confined MV3 extension uploads: the remote endpoint's, or the local `artifactStore`'s. */
  readonly extensions: Extensions.ExtensionsClient;

  constructor(options: BrowserOptions.CreateBrowserOptions = {}) {
    this.#secretVault = options.secretVault ?? new SecretVault();
    this.#defaultChallengeSolver = options.challengeSolver;
    this.#defaultOnChallengeEvent = options.onChallengeEvent;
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
    this.defaultCaBundlePem = options.caBundlePem;

    const remoteEndpoint =
      typeof options.endpoint === "string" && options.endpoint.trim().length > 0
        ? options.endpoint
        : undefined;
    if (remoteEndpoint !== undefined) {
      const apiKey = BrowserOptions.remoteApiKey(options);
      const remote = new RemoteLeaseProvider({
        endpoint: remoteEndpoint,
        apiKey,
        ...(options.fetch ? { fetch: options.fetch } : {}),
      });
      this.provider = remote;
      this.extensions = new Extensions.RemoteExtensionsClient(remote.baseOrigin, apiKey, remote.fetchImpl);
      this.#audit = new RemoteAuditClient({
        endpoint: remote.baseOrigin,
        apiKey,
        ...(options.adminToken ? { adminToken: options.adminToken } : {}),
        ...(options.fetch ? { fetch: options.fetch } : {}),
      });
      this.localProvider = null;
      this.ownsProvider = true;
    } else if (options.provider) {
      this.provider = options.provider;
      this.extensions = new Extensions.LocalExtensionsClient(options.artifactStore);
      this.localProvider = options.provider instanceof LocalLeaseProvider ? options.provider : null;
      this.ownsProvider = false;
    } else {
      const local = new LocalLeaseProvider({
        ...SessionOpen.applyEngineSlotOptions(options),
        defaultRenderProfile: this.defaultRenderProfile,
        secretVault: this.#secretVault,
      });
      this.provider = local;
      this.extensions = new Extensions.LocalExtensionsClient(options.artifactStore);
      this.localProvider = local;
      this.ownsProvider = true;
    }
  }

  get engineInfo(): ChromeBinaryInfo | null {
    return this.localProvider?.engineInfo ?? null;
  }
  get engineSlotInfo() {
    return this.localProvider?.engineSlotInfo ?? null;
  }
  get warmCount(): number {
    return this.localProvider?.warmCount ?? 0;
  }
  get liveTrackedPids(): number[] {
    return this.localProvider?.liveTrackedPids ?? [];
  }
  getAdmissionSnapshot(): Contracts.HostAdmissionSnapshot | null {
    return this.localProvider?.getAdmissionSnapshot() ?? null;
  }
  /** Registers a scoped secret for `fillSecret`; requires the built-in egress exfiltration tripwire. */
  registerSecret(name: string, value: string, options: Contracts.SecretScopeOptions): Contracts.SecretHandle {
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
  listSecrets(): Contracts.SecretHandle[] {
    return this.#secretVault.list();
  }

  /** Remote browsers use the server's `/v1/graduated-reads`; local ones keep an in-process registry. */
  #reads(): GraduatedReads.GraduatedReadClient {
    if (this.provider instanceof RemoteLeaseProvider) return this.provider;
    this.#localReads ??= new GraduatedReads.LocalGraduatedReads();
    return this.#localReads;
  }

  registerGraduatedRead = (
    plan: Contracts.GraduatedReadPlan,
    options?: GraduatedReads.RegisterGraduatedReadOptions,
  ) => this.#reads().registerGraduatedRead(plan, options);
  listGraduatedReads = () => this.#reads().listGraduatedReads();
  /** Runs a registered plan over plain HTTP before any lease; drift resolves to `{ ok: false, quarantine: true }`. */
  executeGraduatedRead = (planId: string, options?: GraduatedReads.ExecuteGraduatedReadCallOptions) =>
    this.#reads().executeGraduatedRead(planId, options);
  deleteGraduatedRead = (planId: string) => this.#reads().deleteGraduatedRead(planId);
  async warmup(count?: number, profile: Contracts.RenderProfile = this.defaultRenderProfile): Promise<void> {
    if (!this.localProvider) return;
    await this.localProvider.warmup(profile, count);
  }
  #remote(): RemoteLeaseProvider {
    if (this.closed) throw browserClosed();
    if (!(this.provider instanceof RemoteLeaseProvider))
      throw new Error("This operation requires a remote endpoint");
    return this.provider;
  }
  #remoteAudit(): RemoteAuditClient {
    this.#remote();
    if (!this.#audit) throw new Error("This operation requires a remote endpoint");
    return this.#audit;
  }

  /** Queries tamper-evident audit logs from the remote daemon or router. Remote only. */
  readonly listAuditEvents = (query?: Audit.AuditQuery & { adminToken?: string }) =>
    this.#remoteAudit().listAuditEvents(query);
  /** Exports contiguous audit logs to the remote artifact store (admin token required). Remote only. */
  readonly exportAuditLogs = (options?: Audit.AuditExportRequest & { adminToken?: string }) =>
    this.#remoteAudit().exportAuditLogs(options);
  /** Principal-scoped files that persist across sessions; mount them with `open({ workspaceId })`. Remote only. */
  readonly workspace = (id: string) => this.#remote().artifacts.workspace(id);
  /** A lease's downloads by lease id or handle: live, or archived after `session.close()`. Remote only. */
  readonly listLeaseDownloads = (lease: string) => this.#remote().artifacts.listLeaseDownloads(lease);
  readonly downloadLeaseArtifact = (lease: string, filename: string, destPath?: string) =>
    this.#remote().artifacts.downloadLeaseArtifact(lease, filename, destPath);
  /** Files staged in a live lease's uploads dir (workspace mounts included) with the paths `upload` takes. */
  readonly listLeaseUploads = (lease: string) => this.#remote().artifacts.listLeaseUploads(lease);
  readonly listLeaseTraces = (lease: string) => this.#remote().artifacts.listLeaseTraces(lease);
  readonly downloadLeaseTrace = (
    lease: string,
    traceId: string,
    destPath?: string,
    options?: { readonly publicKeyPem?: string },
  ) => this.#remote().artifacts.downloadLeaseTrace(lease, traceId, destPath, options);
  readonly #hooks = () => this.#remote().webhooks;
  readonly registerWebhook = (input: Contracts.CreateWebhook) => this.#hooks().registerWebhook(input);
  readonly listWebhooks = () => this.#hooks().listWebhooks();
  readonly deleteWebhook = (id: string) => this.#hooks().deleteWebhook(id);
  /** Dead-lettered webhook deliveries: list, requeue with attempts reset, or drop. Remote only. */
  readonly listWebhookDlq = (options?: WebhookDlqQuery) => this.#hooks().listWebhookDlq(options);
  readonly retryWebhookDelivery = (deliveryId: string) => this.#hooks().retryWebhookDelivery(deliveryId);
  readonly deleteWebhookDelivery = (deliveryId: string) => this.#hooks().deleteWebhookDelivery(deliveryId);
  listSessions(filter?: Parameters<RemoteLeaseProvider["listSessions"]>[0]) {
    return this.#remote().listSessions(filter);
  }

  /** Fetches a URL without opening Chrome; remote browsers route through `POST /v1/fetch`. */
  fetch(url: string, options?: BrowserFetchOptions): Promise<Contracts.RemoteFetchReply> {
    if (this.closed) return Promise.reject(browserClosed());
    const defaults = { upstreamProxy: this.defaultUpstreamProxy, caBundlePem: this.defaultCaBundlePem };
    const remote = this.provider instanceof RemoteLeaseProvider ? this.provider : null;
    return executeBrowserFetch(url, defaults, remote ? (r, o) => remote.fetch(r, o) : null, options);
  }

  async attachSession(leaseIdOrHandle: string): Promise<BrowserSession> {
    const ready = await this.#remote().attachSession(leaseIdOrHandle);
    const { principalId, deadlineMs } = ready.lease;
    const spec: Contracts.SessionSpec = { ...this.#spec({ principalId, egressPolicy: {} }), deadlineMs };
    return this.#adopt(ready, spec, { capability: ready.control.capability }, { attached: ready.control });
  }

  async open(options: BrowserOptions.OpenSessionOptions = {}): Promise<BrowserSession> {
    if (this.closed) throw browserClosed();
    SessionOpen.assertValidEngineLabel(options.engineLabel);
    if (options.profile && (!options.principalId || options.principalId.trim().length === 0)) {
      throw new Error(
        "open({ profile }) requires an explicit principalId so encrypted profiles can be reloaded across sessions",
      );
    }
    const isRemote = this.provider instanceof RemoteLeaseProvider;
    if (options.uploadRoots && isRemote) throw new UnsupportedRemoteOperationError("open({ uploadRoots })");
    if (!this.#denyAllWarned && !options.allow && !options.egressPolicy && !options.quietDenyAllWarning) {
      this.#denyAllWarned = true;
      SessionOpen.warnDenyAll();
    }
    const principalId = options.principalId?.trim() || `principal-${randomUUID().slice(0, 8)}`;
    const loadedProfile = options.profile
      ? SessionOpen.loadSessionProfile(options.profile, principalId)
      : null;
    const { persona: personaInput, humanize: rawHumanize } = normalizeSessionStealth(options);
    const requestedRenderProfile = BrowserOptions.requestedRenderProfile(options, this.defaultRenderProfile);
    // Remote daemons resolve the persona themselves (their host, their proxy).
    const localStealth = isRemote
      ? undefined
      : await SessionOpen.resolveLocalOpenStealth({
          savedFingerprint: loadedProfile?.data.fingerprint,
          stealthOptions: options,
          personaInput,
          explicitRenderProfile: options.renderProfile,
          requestedRenderProfile,
          humanize: rawHumanize,
          enablePdfViewer: options.enablePdfViewer,
          fallbackMode: this.defaultRenderProfile.mode,
          supportedModes: this.localProvider?.getCapacity("local", "local").renderModes,
          upstreamProxy: options.upstreamProxy ?? this.defaultUpstreamProxy,
          requestedEngineLabel: options.engineLabel,
          localEngineSlot: this.localProvider?.engineSlotInfo,
        });
    const effectiveRenderProfile = localStealth?.renderProfile ?? requestedRenderProfile;
    const effectiveHumanize = localStealth ? localStealth.humanize : rawHumanize;
    const resolvedPersona = localStealth?.persona;
    const spec: Parameters<RemoteLeaseProvider["acquire"]>[0] = this.#spec({
      principalId,
      egressPolicy: BrowserOptions.mergeEgressPolicy(options.allow, options.egressPolicy),
      ...(effectiveRenderProfile ? { renderProfile: effectiveRenderProfile } : {}),
      explicitRenderProfile: requestedRenderProfile !== undefined,
      ...(personaInput !== undefined ? { persona: personaInput } : {}),
      ...(options.stealth !== undefined ? { stealth: options.stealth } : {}),
      ...(effectiveHumanize !== undefined ? { humanize: effectiveHumanize } : {}),
      ...(options.upstreamProxy ? { upstreamProxy: options.upstreamProxy } : {}),
      ...(options.ttlMs !== undefined ? { ttlMs: options.ttlMs } : {}),
      ...(options.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {}),
      ...(options.reusePrincipalSlot !== undefined ? { reusePrincipalSlot: options.reusePrincipalSlot } : {}),
    });
    if (options.labels !== undefined || options.workspaceId !== undefined) this.#remote();
    if (options.labels !== undefined) spec.labels = options.labels;
    if (options.workspaceId !== undefined) spec.workspaceId = options.workspaceId;
    if (options.engineLabel !== undefined) spec.engineLabel = options.engineLabel;
    const challengeSolver = options.challengeSolver ?? this.#defaultChallengeSolver;
    const onChallengeEvent = options.onChallengeEvent ?? this.#defaultOnChallengeEvent;
    const { staged, ...extensionFields } = await prepareOpenExtensions(options, this.extensions);
    Object.assign(spec, extensionFields);
    const launch = () =>
      this.#launch(
        spec,
        options.requestId ?? randomUUID(),
        {
          capability: options.capability ?? "full",
          ...(options.uploadRoots ? { uploadRoots: [...options.uploadRoots] } : {}),
          ...(effectiveHumanize !== undefined ? { humanize: effectiveHumanize } : {}),
          ...(resolvedPersona ? { persona: resolvedPersona } : {}),
          ...(staged ? { extensions: staged } : {}),
          ...(requestedRenderProfile !== undefined ? { explicitRenderProfile: true } : {}),
          ...(challengeSolver ? { challengeSolver } : {}),
          ...(onChallengeEvent ? { onChallengeEvent } : {}),
        },
        {
          ...(options.enableDownloads ? { enableDownloads: true } : {}),
          ...(loadedProfile ? { loadedProfile } : {}),
          wait: { waitMs: options.waitMs ?? 0, fixedDeadline: options.deadlineMs !== undefined },
        },
      );
    return staged ? staged.during(launch) : launch();
  }

  #spec({
    ttlMs,
    ...fields
  }: Partial<Contracts.SessionSpec> & {
    egressPolicy: Contracts.EgressPolicy;
    ttlMs?: number;
  }): Contracts.SessionSpec {
    const lastsMs =
      fields.deadlineMs === undefined
        ? (ttlMs ?? BrowserOptions.DEFAULT_SESSION_TTL_MS)
        : fields.deadlineMs - Date.now();
    BrowserOptions.assertSessionTime(lastsMs);
    const deadlineMs = fields.deadlineMs ?? Date.now() + lastsMs;
    return {
      ...fields,
      principalId: fields.principalId ?? `principal-${randomUUID().slice(0, 8)}`,
      engineDigest: this.localProvider?.engineInfo.digest ?? "external",
      renderProfile: fields.renderProfile ?? this.defaultRenderProfile,
      deadlineMs,
    };
  }

  async #launch(
    spec: Contracts.SessionSpec,
    requestId: string,
    origin: SessionOrigin,
    extras: SessionOpen.LaunchExtras = {},
  ): Promise<BrowserSession> {
    if (this.closed) throw browserClosed();
    const closed = () => this.closed;
    const acquired = await SessionOpen.acquireWhenFree(this.provider, spec, requestId, extras.wait, closed);
    if (!acquired.ok) throw new LeaseRefusedError(acquired);
    let ready: Contracts.ReadyResult;
    try {
      if (this.closed) throw browserClosed(); // Ends the lease below instead of handing it out.
      ready = await this.provider.ready(acquired);
    } catch (error) {
      const reason = this.closed ? "pool_shutdown" : "engine_crash";
      await this.provider.end(acquired.leaseId, acquired.generation, reason).catch(() => {});
      throw error;
    }
    return this.#adopt(ready, spec, origin, extras);
  }
  async #adopt(
    { lease, receipt, controlToken }: Contracts.ReadyResult,
    spec: Contracts.SessionSpec,
    origin: SessionOrigin,
    extras: {
      enableDownloads?: boolean;
      loadedProfile?: LoadedProfile;
      attached?: RemoteBrowserControl;
    } = {},
  ): Promise<BrowserSession> {
    let control: Contracts.BrowserControl | undefined;
    let runtime: SessionOpsFacade | undefined;
    let releaseExtensions: (() => void) | undefined;
    try {
      control =
        extras.attached ??
        (await this.provider.openControl(lease, origin.capability, { token: controlToken.token }));
      runtime =
        control instanceof RemoteBrowserControl
          ? createRemoteSessionOps(control)
          : new LocalSession(control, {
              secretVault: this.localProvider?.getLeaseSecretVault(lease.leaseId) ?? this.#secretVault,
              principalId: spec.principalId,
              credentialId: controlToken.tokenId,
              ...(origin.uploadRoots ? { uploadRoots: origin.uploadRoots } : {}),
              ...(origin.humanize !== undefined ? { humanize: origin.humanize } : {}),
            });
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

      const effectiveRenderProfile =
        this.provider instanceof RemoteLeaseProvider
          ? (remoteStealth?.persona?.renderProfile ??
            (origin.explicitRenderProfile ? spec.renderProfile : undefined))
          : spec.renderProfile;
      releaseExtensions = this.#extRegistry.retain(origin.extensions);
      const session = new BrowserSession({
        lease,
        readiness: receipt,
        controlToken,
        control,
        runtime,
        provider: this.provider,
        ...(effectivePersona ? { persona: effectivePersona } : {}),
        ...(effectiveHumanize !== undefined ? { humanize: effectiveHumanize } : {}),
        ...(effectiveRenderProfile ? { renderProfile: effectiveRenderProfile } : {}),
        ...(origin.challengeSolver ? { challengeSolver: origin.challengeSolver } : {}),
        ...(origin.onChallengeEvent ? { onChallengeEvent: origin.onChallengeEvent } : {}),
        ...(extras.loadedProfile ? { profileVersion: extras.loadedProfile.metadata.version } : {}),
        lineage: {
          ...(origin.forkMetadata ? { forkMetadata: origin.forkMetadata } : {}),
          egressPolicy: spec.egressPolicy,
          secretTripwire:
            control instanceof RemoteBrowserControl ? control.secretsSupported : this.#secretTripwireWired,
          secrets: createSessionSecretBackend({
            control,
            lease,
            localProvider: this.localProvider,
            browserVault: this.#secretVault,
            secretTripwireWired: this.#secretTripwireWired,
          }),
          fork: (parent, count, options) => this.#fork(parent, spec, nextOrigin, count, options),
        },
        onClosed: () => {
          this.openSessions.delete(session);
          releaseExtensions?.();
        },
      });
      this.openSessions.add(session);
      return session;
    } catch (error) {
      releaseExtensions?.();
      if (runtime) await runtime.close().catch(() => {});
      else if (control) await control.close().catch(() => {});
      if (!extras.attached)
        await this.provider.end(lease.leaseId, lease.generation, "engine_crash").catch(() => {});
      throw error;
    }
  }

  async #fork(
    parent: BrowserSession,
    parentSpec: Contracts.SessionSpec,
    parentOrigin: SessionOrigin,
    count: number,
    options: Contracts.ForkSessionOptions,
  ): Promise<BrowserSession[]> {
    BrowserOptions.assertSessionTime(options.ttlMs ?? BrowserOptions.DEFAULT_SESSION_TTL_MS);
    const { reusePrincipalSlot: _reuse, ...inherited } = parentSpec;
    const spec: Contracts.SessionSpec = {
      ...inherited,
      egressPolicy: narrowEgressPolicy(parentSpec.egressPolicy, options.egressPolicy),
      deadlineMs: Date.now() + (options.ttlMs ?? BrowserOptions.DEFAULT_SESSION_TTL_MS),
    };
    const origin: SessionOrigin = {
      ...parentOrigin,
      forkMetadata: { parentLeaseId: parent.lease.leaseId, forkedAtMs: Date.now() },
    };
    const launchOne = async (captured: Awaited<ReturnType<typeof capture>>) =>
      hydrate(await this.#launch(spec, randomUUID(), origin), captured);
    const run = async () => {
      const captured = await capture(parent);
      return allOrNothing(Array.from({ length: count }, () => launchOne(captured)));
    };
    return parentOrigin.extensions ? parentOrigin.extensions.during(run) : run();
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
    if (this.ownsProvider && this.localProvider) await this.localProvider.close();
    this.#extRegistry.releaseAll();
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }
}

export function createBrowser(options?: BrowserOptions.CreateBrowserOptions): BelljarBrowser {
  return new BelljarBrowser(options);
}
