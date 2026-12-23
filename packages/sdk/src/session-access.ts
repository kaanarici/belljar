import { debuglog } from "node:util";
// SPDX-License-Identifier: Apache-2.0
import { createHandoffServer, type HandoffAuditEvent, type HandoffServer } from "@belljar/bridge";
import type * as Contracts from "@belljar/contracts";
import { expiryMessage } from "@belljar/contracts";
import { leaseUse } from "@belljar/engine/internal";
import { ActionRefusalError, type EncryptedProfileStore } from "@belljar/runtime";
import { SessionClosedError, type SessionClosedReason } from "./errors.ts";
import { UnsupportedRemoteOperationError } from "./remote-control.ts";
import * as Endpoints from "./session-endpoints.ts";
import type { SessionHandoff, SessionOpsFacade } from "./session-ops.ts";

export interface SaveSessionProfileOptions {
  profileId: string;
  allowedOrigins?: readonly string[];
  expectedVersion?: number;
  ttlMs?: number;
  expiresAtMs?: number;
  /** Embed the session's coherent persona + render/humanize fingerprint inside the encrypted profile (default true). */
  includeFingerprint?: boolean;
}

export interface OpenHandoffEndpointOptions {
  reason?: Contracts.HandoffReason;
  /** How long the person has (default 5 minutes). The session stays alive for all of it, up to 24 hours in total. */
  ttlMs?: number;
  profileStore?: EncryptedProfileStore;
  profileId?: string;
  allowedOrigins?: readonly string[];
  expectedProfileVersion?: number;
  profileTtlMs?: number;
  includeViewerUrl?: boolean;
  quality?: number;
  maxWidth?: number;
  maxHeight?: number;
  everyNthFrame?: number;
  onAudit?: (event: HandoffAuditEvent) => void;
}

export interface HandoffEndpoint extends HandoffServer {
  readonly viewerUrl?: string;
}

/** `attach()` result plus what a Playwright/Puppeteer client needs to connect. */
export interface AttachedCdpController extends Contracts.AttachedController {
  readonly compatibility: Contracts.CdpCompatibilityMode;
  /** Pass with `headers` to `chromium.connectOverCDP(wsEndpoint, { headers })`. */
  readonly wsEndpoint: string;
  readonly headers: Readonly<Record<string, string>>;
}
export class SessionAccess {
  readonly endpoints: Endpoints.SessionEndpoints;
  private readonly control: Contracts.BrowserControl;
  private readonly runtime: SessionOpsFacade;
  private readonly lease: Contracts.ReadyLease;
  constructor(
    { lease, control, controlToken, provider, runtime }: Endpoints.SessionBindings,
    private readonly saveProfile: (
      store: EncryptedProfileStore,
      options: SaveSessionProfileOptions,
    ) => Promise<Contracts.EncryptedProfileMetadata>,
  ) {
    this.lease = lease;
    this.control = control;
    this.runtime = runtime;
    this.endpoints = new Endpoints.SessionEndpoints(lease, control, controlToken, provider, runtime);
  }
  async openCdpEndpoint(options: Endpoints.OpenCdpEndpointOptions) {
    this.assertOpen();
    return this.endpoints.openCdpEndpoint(options);
  }

  private readonly handoffEndpoints = new Set<() => Promise<void>>();
  /** Set as soon as closing starts (or an `onGate` hook ends the session), so later calls fail fast. */
  closedReason: SessionClosedReason | null = null;
  baton: object | null = null;
  /** A person saw the page and has not approved it: only another review, or an explicit resume, ends the pause. */
  #undecidedReview = false;
  readonly #controllers = new Set<() => Promise<void>>();

  /**
   * Hands raw CDP to an outside controller. `exclusive` (default) holds the baton: `goto`/`act`/`run`
   * refuse with `controller_busy` until `release()` (or the endpoint's TTL) returns it.
   */
  async attach(options: Contracts.AttachControllerOptions = {}): Promise<AttachedCdpController> {
    this.assertOpen();
    const mode = options.mode ?? "exclusive";
    const role: Contracts.ControlRole = mode === "exclusive" ? "owner" : "observer";
    Endpoints.resolveCompatibility(role, options.compatibility);
    const holder = {};
    if (mode === "exclusive") {
      this.assertAvailable();
      this.baton = holder;
    }
    let endpoint: Endpoints.CdpBridgeEndpoint;
    try {
      endpoint = await this.openCdpEndpoint({
        role,
        ...(options.ttlMs !== undefined ? { ttlMs: options.ttlMs } : {}),
        ...(options.compatibility ? { compatibility: options.compatibility } : {}),
      });
    } catch (error) {
      if (this.baton === holder) this.baton = null;
      throw error;
    }
    let released = false;
    const release = async (): Promise<void> => {
      if (released) return;
      await endpoint.close();
      released = true;
      clearTimeout(expiry);
      this.#controllers.delete(release);
      if (this.baton === holder) this.baton = null;
    };
    const expiry = setTimeout(
      () => void release().catch(() => debuglog("belljar")("session-access: Release failed")),
      Math.max(0, endpoint.expiresAtMs - Date.now()),
    );
    expiry.unref();
    this.#controllers.add(release);
    return {
      mode,
      role: endpoint.role,
      compatibility: endpoint.compatibility,
      httpUrl: endpoint.httpUrl,
      wsUrl: endpoint.wsUrl,
      wsEndpoint: endpoint.wsEndpoint,
      headers: endpoint.headers,
      token: endpoint.token,
      expiresAtMs: endpoint.expiresAtMs,
      get released(): boolean {
        return released;
      },
      release,
      close: release,
      [Symbol.asyncDispose]: release,
    };
  }

  /** Every call on the session passes here, so it also counts as use of a local browser. */
  assertOpen(): void {
    const use = leaseUse(this.control);
    const reason = this.closedReason ?? use.endedBy;
    if (reason) {
      const why = expiryMessage(reason);
      throw new SessionClosedError(
        reason,
        `session ${this.lease.leaseId} is closed (${reason})${why ? `. ${why}` : ""}`,
      );
    }
    use.touch();
  }

  assertAvailable(): void {
    if (this.baton || this.runtime.handoff().state === "paused_for_human") {
      throw new ActionRefusalError("controller_busy", "Session control is held by another caller");
    }
  }

  wrapHandoff(): SessionHandoff {
    const control = this.runtime.handoff();
    const manual = async <T>(fn: () => Promise<T>): Promise<T> => {
      this.assertOpen();
      if (this.baton) throw new ActionRefusalError("controller_busy", "Release the active controller first");
      return fn();
    };
    return {
      get state() {
        return control.state;
      },
      events: () => control.events(),
      detect: (status) => control.detect(status),
      exportState: () => control.exportState(),
      importState: (state) => control.importState(state),
      pause: (reason, options) => manual(() => control.pause(reason, options)),
      resume: (state, options) =>
        manual(async () => {
          const result = await control.resume(state, options);
          this.#undecidedReview = false;
          return result;
        }),
      cancel: () => manual(() => control.cancel()),
    };
  }

  /**
   * Shares the page with a person and returns control only on their explicit "resume". Cancel, expiry and
   * errors leave the agent paused, so nothing it had planned can still be sent; review again to continue.
   */
  async withHumanControl(
    review: (view: Pick<Endpoints.LiveViewEndpoint, "url" | "expiresAtMs">) => Promise<"resume" | "cancel">,
    options: Omit<Endpoints.OpenLiveViewOptions, "mode"> = {},
  ): Promise<"resume" | "cancel"> {
    this.assertOpen();
    const undecided = this.#undecidedReview;
    if (this.baton || !undecided) this.assertAvailable();
    const holder = {};
    this.baton = holder;
    this.#undecidedReview = false;
    const handoff = this.runtime.handoff();
    let paused = false;
    let shown = false;
    try {
      await handoff.pause();
      paused = true;
      const view = await this.endpoints.openLiveView({ ...options, mode: "interactive" });
      await handoff.pause("manual", { review: true });
      shown = true;
      const cancelled = Promise.withResolvers<"cancel">();
      const cancel = async () => cancelled.resolve("cancel");
      this.#controllers.add(cancel);
      let approved = false;
      const timer = setTimeout(cancel, Math.max(0, view.expiresAtMs - Date.now()));
      try {
        if (this.closedReason || Date.now() >= view.expiresAtMs) return "cancel";
        const result = await Promise.race([
          review({ url: view.url, expiresAtMs: view.expiresAtMs }),
          cancelled.promise,
        ]);
        if (result !== "resume" || view.isClosed) return "cancel";
        if (this.closedReason || Date.now() >= view.expiresAtMs) return "cancel";
        approved = true;
      } finally {
        clearTimeout(timer);
        this.#controllers.delete(cancel);
        try {
          if (!approved && !this.closedReason) await handoff.pause("manual", { review: false });
        } finally {
          // Only once the link is dead may another reviewer be let in.
          await view.close();
          this.#undecidedReview = true;
        }
      }
      // The reviewer's "resume" is the explicit outcome of the person's interval.
      await handoff.resume(undefined, { reviewed: true });
      this.#undecidedReview = false;
      return "resume";
    } finally {
      // Nobody saw the page, so the pause can be undone, unless an earlier review is still undecided.
      if (!shown) this.#undecidedReview = undecided;
      if (paused && !shown && !undecided && !this.closedReason)
        await handoff
          .cancel()
          .catch(() => debuglog("belljar")("session-access: Handoff cancellation failed"));
      if (this.baton === holder) this.baton = null;
    }
  }

  async openLiveView(options: Endpoints.OpenLiveViewOptions = {}): Promise<Endpoints.LiveViewEndpoint> {
    this.assertOpen();
    if (options.mode === "interactive" && (this.baton || this.#undecidedReview))
      throw new ActionRefusalError(
        "controller_busy",
        "A controller or an undecided review holds this session",
      );
    return this.endpoints.openLiveView(options);
  }

  async openHandoffEndpoint(options: OpenHandoffEndpointOptions = {}): Promise<HandoffEndpoint> {
    if (this.runtime.isRemote) {
      throw new UnsupportedRemoteOperationError("openHandoffEndpoint");
    }
    if (Boolean(options.profileStore) !== Boolean(options.profileId)) {
      throw new Error("openHandoffEndpoint requires both profileStore and profileId when saving a profile");
    }

    this.assertOpen();
    const undecided = this.#undecidedReview;
    if (this.baton || !undecided) this.assertAvailable();
    const reason: Contracts.HandoffReason = options.reason ?? "manual";
    const handoff = this.runtime.handoff();
    const holder = {};
    this.baton = holder;
    let dropUse = () => {};
    const release = () => {
      dropUse();
      if (this.baton === holder) this.baton = null;
    };

    let server: HandoffServer;
    let paused = false;
    try {
      const ttlMs = this.endpoints.extendForReview(options.ttlMs);
      await handoff.pause(reason);
      paused = true;
      server = await createHandoffServer({
        control: this.control,
        leaseId: this.lease.leaseId,
        generation: this.lease.generation,
        reason,
        profileSaveAvailable: Boolean(options.profileStore && options.profileId),
        ttlMs,
        quality: options.quality,
        maxWidth: options.maxWidth,
        maxHeight: options.maxHeight,
        everyNthFrame: options.everyNthFrame,
        onAudit: options.onAudit,
        onHumanInput: (seq) => {
          this.runtime.recordHumanInteraction(seq);
        },
        onResume: async ({ saveProfile }) => {
          if (!options.profileStore || !options.profileId || !saveProfile) return { profileSaved: false };
          const profileMetadata = await this.saveProfile(options.profileStore, {
            profileId: options.profileId,
            allowedOrigins: options.allowedOrigins,
            expectedVersion: options.expectedProfileVersion,
            ttlMs: options.profileTtlMs,
          });
          return { profileSaved: true, profileMetadata };
        },
      });
      await handoff.pause(reason, { review: true });
      dropUse = leaseUse(this.control).hold(server.expiresAtMs);
    } catch (error) {
      if (paused && !undecided && !this.closedReason)
        await handoff
          .cancel()
          .catch(() => debuglog("belljar")("session-access: Handoff cancellation failed"));
      release();
      throw error;
    }

    const resolution = server
      .waitForResolution()
      .then(async (result) => {
        if (!this.closedReason) {
          this.#undecidedReview = result.status !== "resumed";
          if (result.status === "resumed") await handoff.resume(undefined, { reviewed: true });
        }
        return result;
      })
      .finally(release);
    const closeEndpoint = async (): Promise<void> => {
      this.handoffEndpoints.delete(closeEndpoint);
      await server.close();
      await resolution;
    };
    this.handoffEndpoints.add(closeEndpoint);

    return {
      handoffId: server.handoffId,
      leaseId: server.leaseId,
      generation: server.generation,
      reason: server.reason,
      port: server.port,
      url: server.url,
      ...(options.includeViewerUrl
        ? { viewerUrl: `${server.url}/view#token=${encodeURIComponent(server.token)}` }
        : {}),
      statusUrl: server.statusUrl,
      streamUrl: server.streamUrl,
      frameUrl: server.frameUrl,
      snapshotUrl: server.snapshotUrl,
      inputUrl: server.inputUrl,
      resumeUrl: server.resumeUrl,
      cancelUrl: server.cancelUrl,
      token: server.token,
      tokenHash: server.tokenHash,
      expiresAtMs: server.expiresAtMs,
      get status() {
        return server.status;
      },
      get isClosed() {
        return server.isClosed;
      },
      get activeViewers() {
        return server.activeViewers;
      },
      get humanInteractionSeq() {
        return server.humanInteractionSeq;
      },
      waitForResolution: () => resolution,
      close: closeEndpoint,
    };
  }
  async close() {
    const drain = (set: Set<() => Promise<void>>) => {
      const list = [...set];
      set.clear();
      return Promise.allSettled(list.map((fn) => fn()));
    };
    await Promise.allSettled([...this.#controllers].map((release) => release()));
    await drain(this.endpoints.endpointClosers);
    await drain(this.handoffEndpoints);
    await this.endpoints.close();
  }
}
