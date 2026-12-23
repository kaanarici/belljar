// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import type * as Contracts from "@belljar/contracts";
import {
  ExtensionValidationError,
  LeaseRefusedError,
  MAX_EXTENSIONS_PER_LEASE,
  narrowEgressPolicy,
  SecretVaultError,
} from "@belljar/contracts";
import {
  type ChromeBinaryInfo,
  LocalLeaseProvider,
  readExtension,
  SecretVault,
  type StagedExtension,
  stageExtension,
} from "@belljar/engine";
import { type FetchPageOptions, fetchPage, type LoadedProfile, resolveSessionRender } from "@belljar/runtime";
import type { SessionBackend } from "./backend.ts";
import { SessionClosedError, SessionsLeftOpenError } from "./errors.ts";
import { allOrNothing, capture, hydrate } from "./fork-state.ts";
import {
  type ExecuteGraduatedReadCallOptions,
  type GraduatedReadsClient,
  localGraduatedReads,
} from "./graduated-reads.ts";
import type { Held } from "./held-session.ts";
import { LocalSession } from "./local-session.ts";
import {
  assertRemoteOptions,
  assertRemoteSession,
  type CreateBrowserOptions,
  endsAt,
  mergeEgressPolicy,
  type OpenSessionOptions,
  type SessionSpec,
} from "./open-options.ts";
import {
  type AuditEventsQuery,
  type ExtensionsClient,
  listAuditEvents,
  RemoteBrowsers,
  type WebhookDlqQuery,
} from "./remote.ts";
import type { DownloadTraceOptions, WorkspaceHandle } from "./remote-files.ts";
import { RemoteHttpError } from "./remote-http.ts";
import { BrowserSession } from "./session.ts";

const DEFAULT_RENDER: Contracts.RenderProfile = {
  mode: "headless-new",
  viewport: { width: 1280, height: 720 },
  locale: "en-US",
};
const DEFAULT_RETRY_MS = 250;

export interface BrowserFetchOptions extends FetchPageOptions {
  /** Public addresses as well as `allowedOrigins`. */
  readonly allowPublicInternet?: boolean;
  /** Remote only: a saved profile whose cookies are sent. */
  readonly profileId?: string;
}
/** What a server decides, or cannot be sent to it. */
const LOCAL_FETCH_ONLY = [
  "profile",
  "upstreamProxy",
  "fallbackUpstreamProxies",
  "caBundlePem",
] as const satisfies readonly (keyof BrowserFetchOptions)[];

export class BelljarBrowser {
  readonly #options: CreateBrowserOptions;
  readonly #local?: LocalLeaseProvider;
  readonly #remote?: RemoteBrowsers;
  readonly #vault: SecretVault;
  /** Every session that is not known to be gone, also while it is being asked for. */
  readonly #held = new Set<Held>();
  #localReads?: GraduatedReadsClient;
  #isClosed = false;
  #closing?: Promise<void>;
  #hasWarned = false;

  constructor(options: CreateBrowserOptions = {}) {
    this.#options = options;
    this.#vault = options.secretVault ?? new SecretVault();
    const { endpoint, apiKey, fetch } = options;
    if (endpoint?.trim()) {
      assertRemoteOptions(options);
      this.#remote = new RemoteBrowsers({ endpoint, apiKey, fetch });
    } else {
      const defaultRenderProfile = options.defaultRenderProfile ?? DEFAULT_RENDER;
      this.#local = new LocalLeaseProvider({ ...options, defaultRenderProfile, secretVault: this.#vault });
    }
  }

  #assertOpen(): void {
    if (this.#isClosed) throw new SessionClosedError("pool_shutdown", "BelljarBrowser instance is closed");
  }
  get #server(): RemoteBrowsers {
    this.#assertOpen();
    if (!this.#remote) throw new Error("This operation requires a remote endpoint");
    return this.#remote;
  }

  get engineInfo(): ChromeBinaryInfo | null {
    return this.#local?.engineInfo ?? null;
  }
  get liveTrackedPids(): number[] {
    return this.#local?.liveTrackedPids ?? [];
  }
  /** Starts browsers ahead of time (default: `warmPoolSize`, or two), and replaces those that are used. */
  async warmup(count?: number, profile = this.#options.defaultRenderProfile ?? DEFAULT_RENDER) {
    const isCounted = typeof this.#options.warmPoolSize === "number";
    await this.#local?.warmup(profile, count ?? (isCounted ? undefined : 2));
  }

  /** For `fillSecret` and `secret` steps in every session. On a daemon, register it on the session instead. */
  registerSecret(name: string, value: string, options: Contracts.SecretScopeOptions): Contracts.SecretHandle {
    if (this.#remote)
      throw new SecretVaultError("tripwire_unavailable", "on a daemon, use session.registerSecret() instead");
    return this.#vault.register(name, value, options);
  }
  deleteSecret(name: string): boolean {
    return this.#vault.delete(name);
  }
  listSecrets(): Contracts.SecretHandle[] {
    return this.#vault.list();
  }

  // Sessions

  async open(options: OpenSessionOptions = {}): Promise<BrowserSession> {
    this.#assertOpen();
    const { profile, allow, egressPolicy, ttlMs, ...rest } = options;
    const deadlineMs = endsAt(ttlMs, options.deadlineMs);
    if (this.#remote) assertRemoteSession(options);
    else if (profile && !profile.store)
      throw new Error("open({ profile }) on a local browser needs the store that has it");
    if (profile?.store && !options.principalId?.trim())
      throw new Error(
        "open({ profile }) requires an explicit principalId so encrypted profiles can be reloaded across sessions",
      );
    if (options.extensions?.length && this.#remote)
      throw new ExtensionValidationError(
        "local_extensions_unsupported_remote: upload with browser.extensions.upload(id, source), then open({ extensionIds })",
      );
    if (options.labels || options.workspaceId || options.extensionIds?.length) void this.#server;
    if (!this.#hasWarned && !allow && !egressPolicy && !options.quietDenyAllWarning) {
      this.#hasWarned = true;
      console.warn(
        '[belljar] open() has no allow-list; goto() will be refused. Pass allow: ["https://site"] or ["*"] ' +
          "(or allow: [] to keep deny-all and silence this warning).",
      );
    }
    const principalId = options.principalId?.trim() || `principal-${randomUUID().slice(0, 8)}`;
    let loaded: LoadedProfile | undefined;
    if (profile?.store) {
      const { store, profileId, allowedOrigins, required } = profile;
      loaded = store.load({ principalId, profileId, allowedOrigins }) ?? undefined;
      if (required && !loaded)
        throw new Error(`Required encrypted profile "${profileId}" not found for principal "${principalId}"`);
    }
    return this.#launch({
      ...rest,
      principalId,
      egressPolicy: mergeEgressPolicy(allow, egressPolicy),
      deadlineMs,
      isDeadlineFixed: options.deadlineMs !== undefined,
      // A persona brings its own geometry, so only a session without one takes the caller's default.
      renderProfile:
        options.renderProfile ??
        (options.persona === undefined && !options.stealth ? this.#options.defaultRenderProfile : undefined),
      profile: loaded,
      serverProfile: profile?.store ? undefined : profile,
    });
  }

  /** Asks again while every browser is busy, for up to `waitMs`. The session's time starts once it has one. */
  async #launch(
    { waitMs = 0, requestId = randomUUID(), ...spec }: SessionSpec,
    forkMetadata?: Contracts.ForkSessionMetadata,
  ): Promise<BrowserSession> {
    const lifetimeMs = spec.deadlineMs - Date.now();
    const giveUpAtMs = Date.now() + waitMs;
    for (let attempt = 0; ; attempt++) {
      this.#assertOpen();
      const deadlineMs = attempt && !spec.isDeadlineFixed ? Date.now() + lifetimeMs : spec.deadlineMs;
      try {
        // A refusal is remembered under its id, so each attempt needs its own.
        const id = attempt ? `${requestId}-${attempt}` : requestId;
        const from = this.#remote ?? { open: this.#openLocal };
        const on = await from.open({ ...spec, deadlineMs }, id, this.#held);
        return this.#adopt(on, spec, forkMetadata);
      } catch (error) {
        // Closing ends one that is still on its way, which then fails for that reason only.
        this.#assertOpen();
        const refusal =
          error instanceof RemoteHttpError && error.code === "capacity_refused"
            ? new LeaseRefusedError(error.reason ?? error.code, error.retryAfterMs)
            : error;
        const leftMs = giveUpAtMs - Date.now();
        if (!(refusal instanceof LeaseRefusedError) || leftMs <= 0) throw refusal;
        // Spread out, or everyone who waits comes back at the same moment for the one free browser.
        const pauseMs = (refusal.retryAfterMs ?? DEFAULT_RETRY_MS) * (0.5 + Math.random());
        await new Promise((resolve) => setTimeout(resolve, Math.min(leftMs, pauseMs)));
      }
    }
  }

  readonly #openLocal = async (spec: SessionSpec, requestId: string): Promise<LocalSession> => {
    const provider = this.#local as LocalLeaseProvider;
    const { extensions = [], principalId, egressPolicy, deadlineMs, upstreamProxy, profile } = spec;
    if (extensions.length > MAX_EXTENSIONS_PER_LEASE)
      throw new ExtensionValidationError("too_many_extensions");
    const render =
      spec.render ??
      (await resolveSessionRender(spec, {
        defaults: this.#options.defaultRenderProfile ?? DEFAULT_RENDER,
        modes: provider.about.renderModes,
        upstreamProxy: upstreamProxy ?? this.#options.upstreamProxy,
      }));
    const staged: StagedExtension[] = [];
    const cleanup = () => {
      for (const extension of staged) extension.cleanup();
    };
    let browser: ReturnType<LocalLeaseProvider["acquire"]> | undefined;
    try {
      for (const source of extensions) staged.push(stageExtension(source));
      const { capability, uploadRoots } = spec;
      const stagedExtensionDirs = staged.map(({ dir }) => dir);
      const { renderProfile } = render;
      browser = provider.acquire(
        {
          principalId,
          egressPolicy,
          deadlineMs,
          upstreamProxy,
          capability,
          renderProfile,
          stagedExtensionDirs,
        },
        requestId,
      );
      void browser.gone.then(cleanup);
      const ready = await browser.ready;
      const session = new LocalSession({ browser, ready, browserVault: this.#vault, render, uploadRoots });
      if (spec.enableDownloads) await session.enableDownloads();
      if (profile) await session.restoreProfileData(profile.data, profile.metadata.allowedOrigins);
      return session;
    } catch (error) {
      if (browser) await browser.end(this.#isClosed ? "pool_shutdown" : "engine_crash").catch(() => {});
      else cleanup();
      throw error;
    }
  };

  async #adopt(
    on: SessionBackend,
    spec: SessionSpec,
    forkMetadata?: Contracts.ForkSessionMetadata,
  ): Promise<BrowserSession> {
    const session = new BrowserSession(on, {
      egressPolicy: spec.egressPolicy,
      forkMetadata,
      profileVersion: spec.profile?.metadata.version ?? on.profileVersion,
      fork: (parent, count, options) => this.#fork(parent, spec, count, options),
      onClosed: (closed) => void this.#held.delete(closed),
    });
    this.#held.add(session);
    // Closed while it was opening: end it instead of handing it out.
    if (this.#isClosed) await session.close("pool_shutdown");
    this.#assertOpen();
    return session;
  }

  async #fork(
    parent: BrowserSession,
    { profile: _, serverProfile: _theirs, requestId: _once, waitMs: _wait, ...spec }: SessionSpec,
    count: number,
    { egressPolicy, ttlMs }: Contracts.ForkSessionOptions,
  ): Promise<BrowserSession[]> {
    const { renderProfile, persona, humanize } = parent;
    const forked: SessionSpec = {
      ...spec,
      extensions: spec.extensions?.map(readExtension),
      egressPolicy: narrowEgressPolicy(spec.egressPolicy, egressPolicy),
      deadlineMs: endsAt(ttlMs),
      render: renderProfile && { renderProfile, persona, humanize },
    };
    const captured = await capture(parent);
    const metadata = { parentLeaseId: parent.lease.leaseId, forkedAtMs: Date.now() };
    const launch = async () => hydrate(await this.#launch(forked, metadata), captured);
    return allOrNothing(Array.from({ length: count }, launch));
  }

  /** A session that is already open on the server, by lease id or handle. */
  async attachSession(leaseIdOrHandle: string): Promise<BrowserSession> {
    const session = await this.#server.attach(leaseIdOrHandle);
    const { principalId, deadlineMs } = session.lease;
    return this.#adopt(session, { principalId, deadlineMs, egressPolicy: session.egressPolicy ?? {} });
  }
  async listSessions(filter?: {
    labels?: Record<string, string>;
    label?: string;
  }): Promise<Contracts.LeaseSummaryV1[]> {
    return this.#server.list(filter);
  }

  // Without a browser

  /** Reads a URL over plain HTTP. On a server, its own network and proxy do it. */
  async fetch(url: string, options: BrowserFetchOptions = {}): Promise<Contracts.RemoteFetchReply> {
    this.#assertOpen();
    if (!this.#remote) {
      const { allowPublicInternet, profileId, allowedOrigins = [], ...rest } = options;
      if (profileId) throw new Error("profileId requires a remote endpoint or local options.profile");
      const { upstreamProxy, caBundlePem } = this.#options;
      const origins = allowPublicInternet ? [...allowedOrigins, "*"] : allowedOrigins;
      return fetchPage(url, { upstreamProxy, caBundlePem, ...rest, allowedOrigins: origins });
    }
    const { signal, ...request } = options;
    const refused = LOCAL_FETCH_ONLY.find((option) => options[option] !== undefined);
    if (refused) throw new Error(`Remote fetch does not take "${refused}": the server has its own`);
    if (request.body instanceof Uint8Array) throw new Error("Remote fetch takes a body as text");
    return this.#remote.fetch({ url, ...request } as Contracts.RemoteFetchRequest, signal);
  }

  /** Plans qualified from a trace, run again over plain HTTP: on the server, or here for a local browser. */
  get #reads(): GraduatedReadsClient {
    if (this.#remote) return this.#remote.graduatedReads;
    this.#localReads ??= localGraduatedReads();
    return this.#localReads;
  }
  registerGraduatedRead(
    plan: Contracts.GraduatedReadPlan,
    options?: { auditEveryN?: number },
  ): Promise<Contracts.GraduatedReadPlanSummary> {
    return this.#reads.register(plan, options);
  }
  listGraduatedReads(): Promise<Contracts.GraduatedReadPlanSummary[]> {
    return this.#reads.list();
  }
  executeGraduatedRead(
    planId: string,
    options?: ExecuteGraduatedReadCallOptions,
  ): Promise<Contracts.GraduatedReadExecutionResult> {
    return this.#reads.execute(planId, options);
  }
  deleteGraduatedRead(planId: string): Promise<boolean> {
    return this.#reads.delete(planId);
  }

  // What a server keeps

  get extensions(): ExtensionsClient {
    return this.#server.extensions;
  }
  workspace(id: string): WorkspaceHandle {
    return this.#server.workspace(id);
  }
  async listLeaseDownloads(lease: string): Promise<Contracts.LeaseDownloadEntry[]> {
    return this.#server.files(lease).downloads();
  }
  async downloadLeaseArtifact(lease: string, filename: string, destPath?: string) {
    return this.#server.files(lease).download(filename, destPath);
  }
  async listLeaseUploads(lease: string) {
    return this.#server.files(lease).uploads();
  }
  async listLeaseTraces(lease: string): Promise<Contracts.ListLeaseTracesReply> {
    return this.#server.files(lease).traces();
  }
  async downloadLeaseTrace(
    lease: string,
    traceId: string,
    destPath?: string,
    options?: DownloadTraceOptions,
  ) {
    return this.#server.files(lease).trace(traceId, destPath, options);
  }
  async registerWebhook(webhook: Contracts.CreateWebhook): Promise<Contracts.RegisteredWebhook> {
    return this.#server.webhooks.register(webhook);
  }
  async listWebhooks(): Promise<Contracts.Webhook[]> {
    return this.#server.webhooks.list();
  }
  async deleteWebhook(id: string): Promise<boolean> {
    return this.#server.webhooks.delete(id);
  }
  /** Events that could not be delivered, newest first. */
  async listWebhookDlq(query?: WebhookDlqQuery): Promise<Contracts.WebhookDeadLetter[]> {
    return this.#server.webhooks.undelivered(query);
  }
  async retryWebhookDelivery(deliveryId: string): Promise<Contracts.WebhookDeadLetter> {
    return this.#server.webhooks.retry(deliveryId);
  }
  async deleteWebhookDelivery(deliveryId: string): Promise<boolean> {
    return this.#server.webhooks.drop(deliveryId);
  }
  async listAuditEvents(query?: AuditEventsQuery): Promise<Contracts.AuditQueryPage> {
    return listAuditEvents(this.#server.server, query);
  }

  /** Ends every session. Fails if one may still be open; call it again to try again. */
  close(): Promise<void> {
    this.#isClosed = true;
    this.#closing ??= this.#close().catch((error: unknown) => {
      this.#closing = undefined;
      throw error;
    });
    return this.#closing;
  }
  async #close(): Promise<void> {
    const ends = new Map<Held, unknown>();
    const end = (held: Held) =>
      held.close("pool_shutdown").then(
        () => ends.set(held, undefined),
        (error: unknown) => ends.set(held, error),
      );
    // One that was still opening is handed over meanwhile, so look again until there is nothing new.
    for (let next = [...this.#held]; next.length; next = [...this.#held].filter((held) => !ends.has(held)))
      await Promise.all(next.map(end));
    // Takes down whatever is left on this machine, or says that it could not.
    if (this.#local) return this.#local.close();
    const left = [...this.#held];
    if (left.length)
      throw new SessionsLeftOpenError(
        left.map(({ lease }) => lease?.leaseId),
        left.map((held) => ends.get(held)),
      );
  }
  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }
}

export function createBrowser(options?: CreateBrowserOptions): BelljarBrowser {
  return new BelljarBrowser(options);
}
