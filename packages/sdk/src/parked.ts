// SPDX-License-Identifier: Apache-2.0
import type {
  AttachControllerOptions,
  HibernatedSessionHandle,
  JavaScriptDialogPolicy,
  RetirementReason,
  ScriptOptions,
  ScriptResult,
  SessionHookOptions,
  SessionHooks,
} from "@belljar/contracts";
import type { SessionTraceHandle, SessionTraceOptions, WatchEvent, WatchOptions } from "@belljar/runtime";
import type { BelljarBrowser } from "./browser.ts";
import { SessionClosedError } from "./errors.ts";
import { HibernationHandleError } from "./hibernate.ts";
import type {
  AttachedCdpController,
  BrowserSession,
  LiveViewEndpoint,
  OpenLiveViewOptions,
  SessionHookRegistration,
} from "./session.ts";

export type ParkedSessionState = "awake" | "parking" | "parked" | "waking" | "closed";

export interface ParkedSessionWakeEvent {
  readonly wakeMs: number;
  readonly kind: HibernatedSessionHandle["kind"];
  readonly wakeCount: number;
}

export interface ParkedSessionOptions {
  /** Idle time before the session is hibernated (integer, 100 ms .. 2^31-1 ms). */
  readonly idleHibernateMs: number;
  /** Passed to `session.hibernate({ ttlMs })`. */
  readonly hibernationTtlMs?: number;
  /** Passed to `browser.resume(handle, { ttlMs })`. */
  readonly resumeTtlMs?: number;
  /** Must match the initial session's principal; resume always checks it. */
  readonly principalId?: string;
  readonly secretKey?: Uint8Array;
  /** Observers: a throwing callback is ignored and never changes the session's state. */
  readonly onPark?: (handle: HibernatedSessionHandle) => void;
  readonly onWake?: (event: ParkedSessionWakeEvent) => void;
  /** Receives idle-park failures, which have no caller to reject. */
  readonly onParkError?: (error: unknown) => void;
}

export interface ParkedSessionStats {
  readonly state: ParkedSessionState;
  readonly parkCount: number;
  readonly wakeCount: number;
  readonly inFlightOps: number;
  readonly lastHandle: HibernatedSessionHandle | null;
}

const MIN_IDLE_MS = 100;
const MAX_TIMER_MS = 2_147_483_647;
const MAX_PARK_BACKOFF_EXPONENT = 6;

/** Provider refusals after which a snapshot can never be resumed (capacity and busy refusals may clear). */
const TERMINAL_SNAPSHOT_REASONS: ReadonlySet<string> = new Set([
  "snapshot_not_found",
  "snapshot_expired",
  "snapshot_integrity_failed",
  "principal_mismatch",
]);

function isTerminalResumeError(error: unknown): boolean {
  if (error instanceof HibernationHandleError) return true;
  return (
    error instanceof Error &&
    error.name === "HibernationError" &&
    "reason" in error &&
    typeof error.reason === "string" &&
    TERMINAL_SNAPSHOT_REASONS.has(error.reason)
  );
}

function notify<A>(callback: ((arg: A) => void) | undefined, arg: A): void {
  try {
    callback?.(arg);
  } catch {
    // observers must never crash the process or change the session's state
  }
}

/**
 * A session that hibernates itself (Chrome reaped, 0 RAM) after `idleHibernateMs` without operations,
 * and resumes transparently on the next call. Concurrent callers share one resume. The parked session
 * owns `initial`: close it through `close()`, not directly. Network receipts and in-page JS state do not
 * survive a park; cookies, storage, URL, tabs, and hooks do. Hooks live on the session at park time
 * (including `initial`'s) and `use()` registrations are re-armed on every wake before any op runs, as is
 * the last `setDialogPolicy()`. Open controllers, live views, watches, and trace recordings keep the
 * session awake until they are released, closed, finished, or stopped.
 */
export class ParkedSession implements AsyncDisposable {
  readonly #browser: BelljarBrowser;
  readonly #options: ParkedSessionOptions;
  readonly #principalId: string;
  #state: ParkedSessionState = "awake";
  #session: BrowserSession | null;
  #handle: HibernatedSessionHandle | null = null;
  #lastHandle: HibernatedSessionHandle | null = null;
  #inFlight = 0;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #parking: Promise<HibernatedSessionHandle> | null = null;
  #waking: Promise<BrowserSession> | null = null;
  #closing: Promise<void> | null = null;
  #parkCount = 0;
  #wakeCount = 0;
  #parkFailures = 0;
  /** Hooks the next live session must carry, in registration order. */
  #carried: SessionHookRegistration[] = [];
  /** `use()` registrations (keyed by their private `hooks` copy) to their disposer on the live session. */
  readonly #own = new Map<SessionHooks, (() => void) | null>();
  #dialogPolicy: JavaScriptDialogPolicy | null = null;
  #closeReason: RetirementReason = "completed";

  constructor(browser: BelljarBrowser, initial: BrowserSession, options: ParkedSessionOptions) {
    const idle = options.idleHibernateMs;
    if (!Number.isInteger(idle) || idle < MIN_IDLE_MS || idle > MAX_TIMER_MS) {
      throw new RangeError(`idleHibernateMs must be an integer in ${MIN_IDLE_MS}..${MAX_TIMER_MS}`);
    }
    const principalId = options.principalId ?? initial.lease.principalId;
    if (principalId !== initial.lease.principalId) {
      throw new Error(`principalId "${principalId}" does not own session ${initial.lease.leaseId}`);
    }
    this.#browser = browser;
    this.#options = options;
    this.#principalId = principalId;
    this.#session = initial;
    this.#armIdle();
  }

  get state(): ParkedSessionState {
    return this.#state;
  }

  stats(): ParkedSessionStats {
    return {
      state: this.#state,
      parkCount: this.#parkCount,
      wakeCount: this.#wakeCount,
      inFlightOps: this.#inFlight,
      lastHandle: this.#lastHandle,
    };
  }

  /** Runs `fn` on a live session, waking it first if parked. The idle timer restarts when no ops remain. */
  async withSession<T>(fn: (session: BrowserSession) => T | Promise<T>): Promise<T> {
    if (this.#state === "closed") throw this.#closedError();
    this.#clearTimer();
    this.#inFlight++;
    try {
      return await fn(await this.#acquire());
    } finally {
      this.#inFlight--;
      this.#armIdle();
    }
  }

  /**
   * Registers hooks that survive every park/wake: armed now if awake, otherwise before the next op runs.
   * Returns their disposer. A remote session refuses `onRequest` (on wake, if registered while parked).
   */
  use(hooks: SessionHooks, options?: SessionHookOptions): () => void {
    if (this.#state === "closed") throw this.#closedError();
    const registration: SessionHookRegistration = {
      hooks: { ...hooks },
      ...(options ? { options: { ...options } } : {}),
    };
    const live = this.#state === "awake" ? this.#session : null;
    this.#own.set(registration.hooks, live ? live.use(registration.hooks, registration.options) : null);
    this.#carried.push(registration);
    return () => {
      if (!this.#own.has(registration.hooks)) return;
      this.#own.get(registration.hooks)?.();
      this.#own.delete(registration.hooks);
      this.#carried = this.#carried.filter((r) => r.hooks !== registration.hooks);
    };
  }

  /** Ensures the session is awake and returns it (restarts the idle timer). */
  wake(): Promise<BrowserSession> {
    return this.withSession((session) => session);
  }

  /** Hibernates now. Rejects while operations are in flight; returns the existing handle if parked. */
  async parkNow(): Promise<HibernatedSessionHandle> {
    if (this.#state === "closed") throw this.#closedError();
    if (this.#inFlight > 0) throw new Error("cannot park while operations are in flight");
    if (this.#parking) return this.#parking;
    if (this.#handle) return this.#handle;
    return this.#park();
  }

  goto(...args: Parameters<BrowserSession["goto"]>): ReturnType<BrowserSession["goto"]> {
    return this.withSession((s) => s.goto(...args));
  }

  snapshot(...args: Parameters<BrowserSession["snapshot"]>): ReturnType<BrowserSession["snapshot"]> {
    return this.withSession((s) => s.snapshot(...args));
  }

  searchSnapshot(
    ...args: Parameters<BrowserSession["searchSnapshot"]>
  ): ReturnType<BrowserSession["searchSnapshot"]> {
    return this.withSession((s) => s.searchSnapshot(...args));
  }

  act(...args: Parameters<BrowserSession["act"]>): ReturnType<BrowserSession["act"]> {
    return this.withSession((s) => s.act(...args));
  }

  run(...args: Parameters<BrowserSession["run"]>): ReturnType<BrowserSession["run"]> {
    return this.withSession((s) => s.run(...args));
  }

  screenshot(): ReturnType<BrowserSession["screenshot"]> {
    return this.withSession((s) => s.screenshot());
  }

  tabs(): ReturnType<BrowserSession["tabs"]> {
    return this.withSession((s) => s.tabs());
  }

  newTab(...args: Parameters<BrowserSession["newTab"]>): ReturnType<BrowserSession["newTab"]> {
    return this.withSession((s) => s.newTab(...args));
  }

  switchTab(...args: Parameters<BrowserSession["switchTab"]>): ReturnType<BrowserSession["switchTab"]> {
    return this.withSession((s) => s.switchTab(...args));
  }

  closeTab(...args: Parameters<BrowserSession["closeTab"]>): ReturnType<BrowserSession["closeTab"]> {
    return this.withSession((s) => s.closeTab(...args));
  }

  /** Only requests made since the last wake: receipts do not survive a park. */
  listNetworkRequests(
    ...args: Parameters<BrowserSession["listNetworkRequests"]>
  ): Promise<ReturnType<BrowserSession["listNetworkRequests"]>> {
    return this.withSession((s) => s.listNetworkRequests(...args));
  }

  inspectNetworkRequest(
    ...args: Parameters<BrowserSession["inspectNetworkRequest"]>
  ): Promise<ReturnType<BrowserSession["inspectNetworkRequest"]>> {
    return this.withSession((s) => s.inspectNetworkRequest(...args));
  }

  /** Dialogs auto-answered since the last wake (dialog history does not survive a park). */
  dialogs(): Promise<ReturnType<BrowserSession["dialogs"]>> {
    return this.withSession((s) => s.dialogs());
  }

  /** Applies now if awake and again on every wake; the parked session never wakes just for this. */
  setDialogPolicy(policy: JavaScriptDialogPolicy): void {
    if (this.#state === "closed") throw this.#closedError();
    if (this.#state === "awake") this.#session?.setDialogPolicy(policy);
    this.#dialogPolicy = policy;
  }

  cookieHeader(
    ...args: Parameters<BrowserSession["cookieHeader"]>
  ): ReturnType<BrowserSession["cookieHeader"]> {
    return this.withSession((s) => s.cookieHeader(...args));
  }

  fork(...args: Parameters<BrowserSession["fork"]>): ReturnType<BrowserSession["fork"]> {
    return this.withSession((s) => s.fork(...args));
  }

  script<T = unknown>(code: string, options?: ScriptOptions): Promise<ScriptResult<T>> {
    return this.withSession((s) => s.script<T>(code, options));
  }

  exportApiSpec(): ReturnType<BrowserSession["exportApiSpec"]> {
    return this.withSession((s) => s.exportApiSpec());
  }

  /** Keeps the session awake until the generator finishes or is returned. */
  async *watch(options?: WatchOptions): AsyncGenerator<WatchEvent, void, void> {
    const { value: session, unpin } = await this.#pin((s) => s);
    try {
      yield* session.watch(options);
    } finally {
      unpin();
    }
  }

  /** Keeps the session awake until the controller is released or its TTL ends. */
  async attach(options?: AttachControllerOptions): Promise<AttachedCdpController> {
    const { value: controller, unpin } = await this.#pin((s) => s.attach(options));
    this.#unpinAt(controller.expiresAtMs, unpin);
    const release = async (): Promise<void> => {
      try {
        await controller.release();
      } finally {
        unpin();
      }
    };
    return {
      mode: controller.mode,
      role: controller.role,
      compatibility: controller.compatibility,
      httpUrl: controller.httpUrl,
      wsUrl: controller.wsUrl,
      wsEndpoint: controller.wsEndpoint,
      headers: controller.headers,
      token: controller.token,
      expiresAtMs: controller.expiresAtMs,
      get released(): boolean {
        return controller.released;
      },
      release,
      close: release,
      [Symbol.asyncDispose]: release,
    };
  }

  /** Keeps the session awake until the live view is closed or its token expires. */
  async openLiveView(options?: OpenLiveViewOptions): Promise<LiveViewEndpoint> {
    const { value: view, unpin } = await this.#pin((s) => s.openLiveView(options));
    this.#unpinAt(view.expiresAtMs, unpin);
    return {
      leaseId: view.leaseId,
      generation: view.generation,
      mode: view.mode,
      url: view.url,
      streamUrl: view.streamUrl,
      frameUrl: view.frameUrl,
      inputUrl: view.inputUrl,
      tokenId: view.tokenId,
      token: view.token,
      expiresAtMs: view.expiresAtMs,
      get isClosed(): boolean {
        return view.isClosed;
      },
      revokeToken: (tokenIdOrHash?: string) => view.revokeToken(tokenIdOrHash),
      async close(): Promise<void> {
        try {
          await view.close();
        } finally {
          unpin();
        }
      },
    };
  }

  /** Keeps the session awake until `stop()`: a park would drop the recorder. */
  async startTraceRecording(options?: SessionTraceOptions): Promise<SessionTraceHandle> {
    const { value: handle, unpin } = await this.#pin((s) => s.startTraceRecording(options));
    return {
      recorder: handle.recorder,
      async stop(privateKeyPem?: string) {
        try {
          return await handle.stop(privateKeyPem);
        } finally {
          unpin();
        }
      },
    };
  }

  /** Waits for any park or wake to settle, closes the live session, and drops the handle. Idempotent. */
  close(reason: RetirementReason = "completed"): Promise<void> {
    this.#closing ??= this.#close(reason);
    return this.#closing;
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }

  async #close(reason: RetirementReason): Promise<void> {
    this.#state = "closed";
    this.#closeReason = reason;
    this.#clearTimer();
    await Promise.allSettled([this.#parking, this.#waking]);
    const session = this.#session;
    this.#session = null;
    this.#handle = null;
    this.#lastHandle = null;
    this.#carried = [];
    this.#own.clear();
    if (session) await session.close(reason);
  }

  async #acquire(): Promise<BrowserSession> {
    for (;;) {
      const state = this.#state;
      if (state === "closed") throw this.#closedError();
      if (state === "awake" && this.#session) return this.#session;
      if (state === "parking") {
        await this.#parking?.catch(() => undefined);
        continue;
      }
      return this.#wake();
    }
  }

  #wake(): Promise<BrowserSession> {
    if (this.#waking) return this.#waking;
    const handle = this.#handle;
    if (!handle) return Promise.reject(new Error("parked session has no hibernation handle"));
    this.#state = "waking";
    this.#waking = this.#resume(handle).finally(() => {
      this.#waking = null;
    });
    return this.#waking;
  }

  async #resume(handle: HibernatedSessionHandle): Promise<BrowserSession> {
    const started = performance.now();
    let session: BrowserSession;
    try {
      session = await this.#browser.resume(handle, {
        principalId: this.#principalId,
        ...(this.#options.resumeTtlMs !== undefined ? { ttlMs: this.#options.resumeTtlMs } : {}),
        ...(this.#options.secretKey ? { secretKey: this.#options.secretKey } : {}),
      });
    } catch (error) {
      if (this.#state === "waking") {
        // A handle that fails authentication/expiry, or whose snapshot is gone, never becomes valid again.
        if (isTerminalResumeError(error)) {
          this.#handle = null;
          this.#state = "closed";
        } else {
          this.#state = "parked";
        }
      }
      throw error;
    }
    try {
      // Policy before any caller op: a session whose hooks cannot be armed is never handed out.
      await this.#armCarriedHooks(session);
      if (this.#dialogPolicy) session.setDialogPolicy(this.#dialogPolicy);
    } catch (error) {
      await session.close("client_ended").catch(() => undefined);
      if (this.#state === "waking") this.#state = "parked";
      throw error;
    }
    // close() reaps this session after the wake settles.
    this.#session = session;
    if (this.#state === "closed") throw this.#closedError();
    this.#handle = null;
    this.#state = "awake";
    this.#wakeCount++;
    notify(this.#options.onWake, {
      wakeMs: performance.now() - started,
      kind: handle.kind,
      wakeCount: this.#wakeCount,
    });
    return session;
  }

  /** Installs every carried hook `session` lacks (including ones `use()`d meanwhile) and waits until armed. */
  async #armCarriedHooks(session: BrowserSession): Promise<void> {
    for (;;) {
      const present = new Set(session.hookRegistrations.map((r) => r.hooks));
      const missing = this.#carried.filter((r) => !present.has(r.hooks));
      if (missing.length === 0) return;
      const disposers = await session.installHooks(missing);
      for (const [i, registration] of missing.entries()) {
        const off = disposers[i];
        if (!this.#carried.includes(registration)) off?.();
        else if (this.#own.has(registration.hooks)) this.#own.set(registration.hooks, off ?? null);
      }
    }
  }

  #park(): Promise<HibernatedSessionHandle> {
    const session = this.#session;
    if (this.#state !== "awake" || !session) {
      return Promise.reject(new Error(`cannot park a ${this.#state} session`));
    }
    this.#clearTimer();
    this.#state = "parking";
    this.#parking = this.#hibernate(session).finally(() => {
      this.#parking = null;
    });
    return this.#parking;
  }

  async #hibernate(session: BrowserSession): Promise<HibernatedSessionHandle> {
    // Everything live now (initial's hooks, `use()`d ones, ones added through withSession) wakes with it.
    this.#carried = [...session.hookRegistrations];
    let handle: HibernatedSessionHandle;
    try {
      handle = await session.hibernate({
        ...(this.#options.hibernationTtlMs !== undefined ? { ttlMs: this.#options.hibernationTtlMs } : {}),
        ...(this.#options.secretKey ? { secretKey: this.#options.secretKey } : {}),
      });
    } catch (error) {
      if (this.#state === "parking") {
        const live = await session.tabs().then(
          () => true,
          () => false,
        );
        if (this.#state === "parking") {
          if (live) {
            this.#state = "awake";
            // `use()` during the failed park only queued its hooks.
            await this.#armCarriedHooks(session).catch(() => undefined);
          } else {
            this.#session = null;
            this.#state = "closed";
            await session.close("engine_crash").catch(() => undefined);
          }
        }
      }
      throw error;
    }
    this.#session = null;
    if (this.#state === "closed") return handle;
    this.#parkCount++;
    this.#parkFailures = 0;
    for (const hooks of this.#own.keys()) this.#own.set(hooks, null);
    this.#handle = handle;
    this.#lastHandle = handle;
    this.#state = "parked";
    notify(this.#options.onPark, handle);
    return handle;
  }

  #armIdle(): void {
    this.#clearTimer();
    if (this.#state !== "awake" || this.#inFlight > 0) return;
    // A failed idle park retries with exponential backoff so a live Chrome is not left resident forever.
    const backoff = 2 ** Math.min(this.#parkFailures, MAX_PARK_BACKOFF_EXPONENT);
    const timer = setTimeout(
      () => {
        this.#timer = null;
        if (this.#inFlight !== 0 || this.#state !== "awake" || !this.#session) return;
        this.#park().catch((error: unknown) => {
          this.#parkFailures++;
          notify(this.#options.onParkError, error);
          this.#armIdle();
        });
      },
      Math.min(MAX_TIMER_MS, this.#options.idleHibernateMs * backoff),
    );
    timer.unref?.();
    this.#timer = timer;
  }

  /** Wakes the session and holds it awake (as an in-flight op) until `unpin()`. */
  async #pin<T>(open: (session: BrowserSession) => T | Promise<T>): Promise<{ value: T; unpin: () => void }> {
    if (this.#state === "closed") throw this.#closedError();
    this.#clearTimer();
    this.#inFlight++;
    let pinned = true;
    const unpin = (): void => {
      if (!pinned) return;
      pinned = false;
      this.#inFlight--;
      this.#armIdle();
    };
    try {
      return { value: await open(await this.#acquire()), unpin };
    } catch (error) {
      unpin();
      throw error;
    }
  }

  #unpinAt(expiresAtMs: number, unpin: () => void): void {
    setTimeout(unpin, Math.min(MAX_TIMER_MS, Math.max(0, expiresAtMs - Date.now()))).unref?.();
  }

  #clearTimer(): void {
    if (this.#timer === null) return;
    clearTimeout(this.#timer);
    this.#timer = null;
  }

  #closedError(): SessionClosedError {
    return new SessionClosedError(this.#closeReason, "parked session is closed");
  }
}

export function createParkedSession(
  browser: BelljarBrowser,
  initial: BrowserSession,
  options: ParkedSessionOptions,
): ParkedSession {
  return new ParkedSession(browser, initial, options);
}
