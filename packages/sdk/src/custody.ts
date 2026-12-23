// SPDX-License-Identifier: Apache-2.0
// Lending a session to someone else, a driver or a person, and getting it back.
import type * as Contracts from "@belljar/contracts";
import { ActionRefusalError, clockSays, defined, ignored, PAUSED } from "@belljar/contracts";
import type { EncryptedProfileStore } from "@belljar/runtime";
import type * as Backend from "./backend.ts";
import { SessionClosedError, type SessionClosedReason } from "./errors.ts";
import { advised } from "./refusal.ts";
import { UnsupportedRemoteOperationError } from "./remote-http.ts";

const log = ignored("custody");
/** What the client itself knows before it asks anybody. */
export const ATTACHED = "An exclusive controller is attached; its release() gives control back";
const busy = (detail: string) => new ActionRefusalError("controller_busy", detail);

/** What a Playwright or Puppeteer client connects with, until `release()`. */
export type AttachedCdpController = Contracts.AttachedController &
  Pick<Backend.CdpBridgeEndpoint, "compatibility" | "wsEndpoint" | "headers">;

export interface SaveSessionProfileOptions {
  profileId: string;
  allowedOrigins?: readonly string[];
  expectedVersion?: number;
  ttlMs?: number;
  expiresAtMs?: number;
}

export interface OpenHandoffEndpointOptions {
  reason?: Contracts.HandoffReason;
  /** How long the person has: 5 minutes unless given. The session stays alive for as long, up to 24 hours in all. */
  ttlMs?: number;
  fps?: number;
  /** Adds `viewerUrl`, a link that already holds the token. */
  includeViewerUrl?: boolean;
  /** With `profileId`: saves the login the person left behind. */
  profileStore?: EncryptedProfileStore;
  profileId?: string;
  allowedOrigins?: readonly string[];
  expectedProfileVersion?: number;
  profileTtlMs?: number;
}

export interface HandoffEndpoint {
  readonly reason: Contracts.HandoffReason;
  readonly url: string;
  readonly viewerUrl?: string;
  readonly streamUrl: string;
  readonly frameUrl: string;
  readonly inputUrl: string;
  /** What the page's button does: `POST` with the token gives control back. */
  readonly resumeUrl: string;
  readonly token: string;
  readonly expiresAtMs: number;
  readonly status: Contracts.HandoffEndpointStatus;
  waitForResolution(): Promise<Contracts.HandoffResolution>;
  close(): Promise<void>;
}

type ViewOptions = Omit<Parameters<Backend.SessionBackend["openLiveView"]>[0], "mode">;
type Decision = "resume" | "cancel";

export class Custody {
  /** Set once the session closes or a gate hook gives it up, so that later calls fail at once. */
  closedReason?: SessionClosedReason;
  #holder?: object;
  /** A person saw the page and has not approved it. Another review, or an explicit resume, ends the pause. */
  #isUndecided = false;
  /** What ends with the session, by how to end it. */
  readonly #lent = new Set<() => Promise<void>>();

  constructor(
    private readonly on: Backend.SessionBackend,
    private readonly saveProfile: (
      store: EncryptedProfileStore,
      options: SaveSessionProfileOptions,
    ) => Promise<Contracts.EncryptedProfileMetadata>,
  ) {}

  get isHeld(): boolean {
    return this.#holder !== undefined;
  }
  assertOpen(): void {
    const reason = this.closedReason ?? this.on.endedBy;
    if (reason) {
      const why = clockSays(reason);
      const closed = `session ${this.on.lease.leaseId} is closed (${reason})`;
      throw new SessionClosedError(reason, why ? `${why}: ${closed}` : closed);
    }
    this.on.touch?.();
  }
  assertAvailable(): void {
    this.assertOpen();
    if (this.isHeld) throw busy(ATTACHED);
    const { state, words = PAUSED } = this.on.handoff();
    if (state === "paused_for_human") throw advised(busy(words));
  }

  #hold(): () => void {
    const holder = {};
    this.#holder = holder;
    return () => {
      if (this.#holder === holder) this.#holder = undefined;
    };
  }

  #lend<T extends { close(): Promise<void> }>(endpoint: T): T {
    const end = endpoint.close;
    const close = async () => {
      await end();
      this.#lent.delete(close);
    };
    this.#lent.add(close);
    return Object.defineProperty(endpoint, "close", { value: close });
  }

  async openCdpEndpoint(options: Backend.OpenCdpEndpointOptions = {}): Promise<Backend.CdpBridgeEndpoint> {
    this.assertOpen();
    if (options.compatibility === "playwright" && options.role === "observer")
      throw new TypeError('compatibility: "playwright" needs an owner endpoint (attach mode "exclusive")');
    return this.#lend(await this.on.openCdpEndpoint(options));
  }

  async openLiveView(options: Backend.OpenLiveViewOptions = {}): Promise<Backend.LiveViewEndpoint> {
    this.assertOpen();
    if (options.mode === "interactive" && (this.isHeld || this.#isUndecided))
      throw busy("A controller or an undecided review holds this session");
    return this.#lend(await this.on.openLiveView(options));
  }

  /** Lends raw CDP. `exclusive` (default) keeps everyone else from acting until it is released or expires. */
  async attach({
    mode = "exclusive",
    ttlMs,
    compatibility,
  }: Contracts.AttachControllerOptions = {}): Promise<AttachedCdpController> {
    this.assertOpen();
    const isExclusive = mode === "exclusive";
    if (isExclusive) this.assertAvailable();
    const giveBack = isExclusive ? this.#hold() : () => {};
    let endpoint: Backend.CdpBridgeEndpoint;
    try {
      const role = isExclusive ? "owner" : "observer";
      endpoint = await this.openCdpEndpoint({ role, ttlMs, compatibility });
    } catch (error) {
      giveBack();
      throw error;
    }
    let isReleased = false;
    const release = async () => {
      if (isReleased) return;
      await endpoint.close();
      isReleased = true;
      clearTimeout(expiry);
      giveBack();
    };
    const expiry = setTimeout(
      () => release().catch(log),
      Math.max(0, endpoint.expiresAtMs - Date.now()),
    ).unref();
    const {
      role,
      compatibility: granted,
      httpUrl,
      wsUrl,
      wsEndpoint,
      headers,
      token,
      expiresAtMs,
    } = endpoint;
    return {
      mode,
      role,
      compatibility: granted,
      httpUrl,
      wsUrl,
      wsEndpoint,
      headers,
      token,
      expiresAtMs,
      get released() {
        return isReleased;
      },
      release,
      close: release,
      [Symbol.asyncDispose]: release,
    };
  }

  handoff(): Backend.SessionHandoff {
    const handoff = this.on.handoff();
    const assertFree = () => {
      this.assertOpen();
      if (this.isHeld) throw busy("Release the active controller first");
    };
    return {
      get state() {
        return handoff.state;
      },
      events: () => handoff.events(),
      detect: () => handoff.detect(),
      exportState: () => handoff.exportState(),
      importState: (state) => handoff.importState(state),
      pause: async (reason, options) => {
        assertFree();
        return handoff.pause(reason, options);
      },
      resume: async (state, options) => {
        assertFree();
        const resumed = await handoff.resume(state, options);
        this.#isUndecided = false;
        return resumed;
      },
      cancel: async () => {
        assertFree();
        return handoff.cancel();
      },
    };
  }

  /** Pauses the agent and lets a person act. `settle` says how that ended, `over` when their time is up. */
  async #show(reason: Contracts.HandoffReason, options: ViewOptions) {
    this.assertOpen();
    const wasUndecided = this.#isUndecided;
    if (this.isHeld || !wasUndecided) this.assertAvailable();
    const giveBack = this.#hold();
    const handoff = this.on.handoff();
    let isPaused = false;
    let opened: Backend.LiveViewEndpoint | undefined;
    try {
      await handoff.pause(reason);
      isPaused = true;
      opened = await this.on.openLiveView({ ...options, mode: "interactive" });
      await handoff.pause(reason, { review: true });
    } catch (error) {
      await opened?.close().catch(log);
      // Nobody saw the page, so the pause can be undone, unless an earlier review is still undecided.
      if (isPaused && !wasUndecided && !this.closedReason) await handoff.cancel().catch(log);
      giveBack();
      throw error;
    }
    const view = opened;
    this.#isUndecided = false;
    const over = Promise.withResolvers<void>();
    const end = async () => over.resolve();
    this.#lent.add(end);
    const expiry = setTimeout(over.resolve, Math.max(0, view.expiresAtMs - Date.now()));
    const settle = async (isApproved: boolean): Promise<void> => {
      clearTimeout(expiry);
      this.#lent.delete(end);
      try {
        try {
          if (!isApproved && !this.closedReason) await handoff.pause("manual", { review: false });
        } finally {
          // Only once the link is dead may another reviewer be let in.
          await view.close();
          this.#isUndecided = true;
        }
        if (!isApproved) return;
        await handoff.resume(undefined, { reviewed: true });
        this.#isUndecided = false;
      } finally {
        giveBack();
      }
    };
    return { view, over: over.promise, settle };
  }

  /**
   * Shows the page to a person and gives control back only on their "resume". A no, the end of the link and
   * errors leave the agent paused, so that nothing it had planned is still sent. Review again to go on.
   */
  async withHumanControl(
    review: (view: Pick<Backend.LiveViewEndpoint, "url" | "expiresAtMs">) => Promise<Decision>,
    options: Omit<Backend.OpenLiveViewOptions, "mode"> = {},
  ): Promise<Decision> {
    const { view, over, settle } = await this.#show("manual", options);
    const { url, expiresAtMs } = view;
    let isApproved = false;
    try {
      const answer = await Promise.race([review({ url, expiresAtMs }), over]);
      isApproved = answer === "resume" && !this.closedReason && Date.now() < expiresAtMs;
    } finally {
      await settle(isApproved);
    }
    return isApproved ? "resume" : "cancel";
  }

  /** A page on this machine whose own button gives control back, for when there is no app to ask. */
  async openHandoffEndpoint({
    reason = "manual",
    ttlMs,
    fps,
    includeViewerUrl,
    ...save
  }: OpenHandoffEndpointOptions = {}): Promise<HandoffEndpoint> {
    if (this.on.isRemote) throw new UnsupportedRemoteOperationError("openHandoffEndpoint");
    const { profileStore, profileId, allowedOrigins } = save;
    if (Boolean(profileStore) !== Boolean(profileId))
      throw new Error("openHandoffEndpoint requires both profileStore and profileId when saving a profile");
    const ended = Promise.withResolvers<Contracts.HandoffResolution["status"]>();
    const { view, over, settle } = await this.#show(reason, {
      ttlMs,
      fps,
      onReturn: () => ended.resolve("resumed"),
    });
    void over.then(() => ended.resolve(this.closedReason ? "cancelled" : "expired"));
    let status: Contracts.HandoffEndpointStatus = "paused";
    const resolve = async (): Promise<Contracts.HandoffResolution> => {
      const outcome = await ended.promise;
      let profileMetadata: Contracts.EncryptedProfileMetadata | undefined;
      let isApproved = false;
      try {
        if (outcome === "resumed" && profileStore && profileId)
          profileMetadata = await this.saveProfile(profileStore, {
            profileId,
            allowedOrigins,
            expectedVersion: save.expectedProfileVersion,
            ttlMs: save.profileTtlMs,
          });
        isApproved = outcome === "resumed";
      } finally {
        await settle(isApproved);
        status = isApproved ? outcome : outcome === "resumed" ? "cancelled" : outcome;
      }
      const profileSaved = profileMetadata !== undefined;
      return defined({ status: outcome, reason, resolvedAtMs: Date.now(), profileSaved, profileMetadata });
    };
    const resolution = resolve();
    resolution.catch(log);
    const [url = ""] = view.url.split("#", 1);
    const { streamUrl, frameUrl, inputUrl, token, expiresAtMs } = view;
    return {
      reason,
      url,
      viewerUrl: includeViewerUrl ? view.url : undefined,
      streamUrl,
      frameUrl,
      inputUrl,
      resumeUrl: `${url}/return`,
      token,
      expiresAtMs,
      get status() {
        return status;
      },
      waitForResolution: () => resolution,
      async close() {
        ended.resolve("cancelled");
        await resolution;
      },
    };
  }

  /** Ends whatever is still lent. */
  async close(): Promise<void> {
    await Promise.allSettled([...this.#lent].map((end) => end()));
  }
}
