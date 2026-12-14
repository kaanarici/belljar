import { debuglog } from "node:util";
// SPDX-License-Identifier: Apache-2.0
import type * as Contracts from "@belljar/contracts";
import { EgressRefusedError } from "@belljar/contracts";
import { QuietBrowserControl } from "@belljar/engine";
import {
  ActionRefusalError,
  executeSandboxedScript,
  refusedActReceipt,
  refusedBatchReceipt,
} from "@belljar/runtime";
import { HookBus, refusalHookReason, withTarget } from "./hooks.ts";
import { UnsupportedRemoteOperationError } from "./remote-control.ts";
import type { SessionAccess } from "./session-access.ts";
import type * as Endpoints from "./session-endpoints.ts";
import type { SessionOpsFacade } from "./session-ops.ts";

function throwIfRefused<R extends { effect?: string; evidence?: { reason?: string } }>(
  receipt: R,
  detail: string | undefined,
  throwOnRefusal: boolean | undefined,
): R {
  if (!throwOnRefusal || receipt.effect !== "refused") return receipt;
  const reason = (receipt.evidence?.reason ?? "target_not_found") as Contracts.ActionRefusalReason;
  throw new ActionRefusalError(reason, detail ?? `Action refused (${reason})`);
}

/** One `use()` call: the exact `hooks` object and options it was registered with. */
export interface SessionHookRegistration {
  readonly hooks: Contracts.SessionHooks;
  readonly options?: Contracts.SessionHookOptions;
}

interface ActionSession {
  readonly lease: Contracts.ReadyLease;
  detectHandoff(): Promise<Contracts.HandoffDetection>;
  tabs(): Promise<Contracts.TabInfo[]>;
  screenshot(): Promise<Uint8Array>;
  snapshot(options?: Contracts.SnapshotOptions): Promise<Contracts.PageSnapshot>;
  openLiveView(options?: Endpoints.OpenLiveViewOptions): Promise<Endpoints.LiveViewEndpoint>;
  openCdpEndpoint(options?: Endpoints.OpenCdpEndpointOptions): Promise<Endpoints.CdpBridgeEndpoint>;
  close(reason: Contracts.RetirementReason): Promise<Contracts.RetirementReceipt>;
}
export class SessionActions {
  constructor(
    control: Contracts.BrowserControl,
    private readonly runtime: SessionOpsFacade,
    private readonly access: SessionAccess,
    private readonly session: ActionSession,
    private readonly retired: () => boolean,
  ) {
    this.#control = control;
  }
  close() {
    this.#hooks.close();
  }

  readonly #control: Contracts.BrowserControl;
  readonly #hooks = new HookBus();
  /** Live `use()` registrations in order, so a successor session (park/wake) can re-install them. */
  readonly #hookRegistrations: SessionHookRegistration[] = [];
  /** Pending `Fetch` re-configuration from `use({ onRequest })`; every mutating op awaits it. Never rejects. */
  #hookSync: Promise<void> = Promise.resolve();
  /** Engine hook state; `null` after a failed sync so the next op retries. */
  #requestHookInstalled: boolean | null = false;
  #hookSyncError: unknown = null;
  #inGate = false;

  async goto(url: string, options?: Contracts.NavigateOptions): Promise<Contracts.NavigateResult> {
    await this.ready();
    const audit: Contracts.HookAuditEntry[] = [];
    let target = url;
    if (this.#hooks.has("beforeAction")) {
      const verdict = await this.#hooks.beforeAction({ op: "goto", url }, audit);
      if (verdict.kind === "deny") throw new ActionRefusalError("hook_denied", verdict.reason);
      if (verdict.step.op !== "goto") {
        throw new ActionRefusalError("hook_denied", "beforeAction may only replace goto with another goto");
      }
      target = verdict.step.url;
    }
    const res = await this.runtime.goto(target, options);
    if (res.receipt.outcome === "egress_refused" && options?.throwOnRefusal !== false) {
      throw new EgressRefusedError(
        target,
        res.receipt.refusalReason ?? "origin_not_allowed",
        res.receipt.detail,
      );
    }
    if (res.receipt.outcome !== "egress_refused") await this.#gate(undefined, undefined, audit);
    return res;
  }

  /**
   * Registers hooks (chained in registration order) and returns their disposer.
   * `onRequest` runs only after egress/SSRF checks pass and is local-session only.
   */
  use(hooks: Contracts.SessionHooks, options?: Contracts.SessionHookOptions): () => void {
    this.access.assertOpen();
    if (hooks.onRequest && !(this.#control instanceof QuietBrowserControl)) {
      throw new UnsupportedRemoteOperationError("use({ onRequest })");
    }
    const off = this.#hooks.use(hooks, options);
    const registration: SessionHookRegistration = { hooks, ...(options ? { options: { ...options } } : {}) };
    this.#hookRegistrations.push(registration);
    this.#syncRequestHook();
    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      off();
      const at = this.#hookRegistrations.indexOf(registration);
      if (at !== -1) this.#hookRegistrations.splice(at, 1);
      if (!this.retired()) this.#syncRequestHook();
    };
  }

  /** Registered hooks in registration order (live `use()` calls not yet disposed). */
  get hookRegistrations(): readonly SessionHookRegistration[] {
    return [...this.#hookRegistrations];
  }

  /** Resolves once every `use({ onRequest })` is armed in the engine; rejects if one could not be. */
  whenHooksReady(): Promise<void> {
    return this.#awaitHookSync();
  }

  /** Registers `registrations` in order, waits until they are armed, and returns their disposers. */
  async installHooks(registrations: readonly SessionHookRegistration[]): Promise<Array<() => void>> {
    const disposers = registrations.map(({ hooks, options }) => this.use(hooks, options));
    await this.whenHooksReady();
    return disposers;
  }

  #syncRequestHook(): void {
    const control = this.#control;
    const wanted = this.#hooks.has("onRequest");
    if (!(control instanceof QuietBrowserControl) || wanted === this.#requestHookInstalled) return;
    this.#requestHookInstalled = wanted;
    this.#hookSync = this.#hookSync.then(async () => {
      try {
        await control.setRequestHook(wanted ? (request) => this.#hooks.onRequest(request) : null);
        this.#hookSyncError = null;
      } catch (error) {
        this.#requestHookInstalled = null;
        // Only a missing `onRequest` policy must stop ops; a failed uninstall leaves a hook that continues.
        this.#hookSyncError = wanted ? error : null;
      }
    });
  }

  /** Retries a failed `onRequest` install, then fails closed (once per op) if it still is not in place. */
  async #awaitHookSync(): Promise<void> {
    this.#syncRequestHook();
    await this.#hookSync;
    const error = this.#hookSyncError;
    this.#hookSyncError = null;
    if (error) throw error;
  }

  async ready(): Promise<void> {
    this.access.assertOpen();
    await this.#awaitHookSync();
    this.access.assertAvailable();
  }

  /** Runs `onGate` hooks when a gate is detected; detection only runs if an `onGate` hook exists. */
  async #gate(
    known: Contracts.HandoffDetection | undefined,
    title: string | undefined,
    audit: Contracts.HookAuditEntry[],
  ): Promise<Contracts.HandoffDetection | undefined> {
    if (this.#inGate || !this.#hooks.has("onGate")) return known;
    const detection =
      known ??
      (await this.session
        .detectHandoff()
        .catch(() => debuglog("belljar")("session-actions: Handoff probe unavailable")));
    if (!detection?.needed) return known;
    this.#inGate = true;
    try {
      const decision = await this.#hooks.onGate(
        {
          detection,
          url: detection.url,
          title: title ?? (await this.session.tabs().catch(() => [])).find((t) => t.active)?.title ?? "",
          screenshot: () => this.session.screenshot(),
          snapshot: () => this.session.snapshot({ readOnly: true }),
          openLiveView: (opts) => this.session.openLiveView(opts),
          openCdpEndpoint: (opts) => this.session.openCdpEndpoint(opts),
        },
        audit,
      );
      if (decision === "end") {
        this.access.closedReason = "gate_ended";
        await this.session.close("client_ended");
      }
    } finally {
      this.#inGate = false;
    }
    return detection;
  }

  async #hookedAct(
    step: Contracts.ActionStep,
    options: Contracts.ActOptions | undefined,
  ): Promise<Contracts.ActReceipt> {
    const audit: Contracts.HookAuditEntry[] = [];
    let attempt = 0;
    const exec = async (
      next: Contracts.ActionStep,
    ): Promise<{ step: Contracts.ActionStep; receipt: Contracts.ActReceipt }> => {
      const verdict = await this.#hooks.beforeAction(next, audit);
      if (verdict.kind === "deny") {
        return {
          step: next,
          receipt: refusedActReceipt(this.session.lease, next, "hook_denied", verdict.reason),
        };
      }
      const key = options?.idempotencyKey;
      const receipt = await this.runtime.act(verdict.step, {
        ...options,
        throwOnRefusal: false,
        ...(attempt > 0 ? { snapshotId: undefined } : {}),
        ...(key && attempt > 0 ? { idempotencyKey: `${key}#retry${attempt}` } : {}),
      });
      attempt += 1;
      return { step: verdict.step, receipt };
    };
    let { step: current, receipt } = await exec(step);
    const reason = refusalHookReason(receipt);
    if (reason && this.#hooks.has("onRefusal")) {
      const target = await this.#hooks.onRefusal(
        {
          step: current,
          reason,
          receipt,
          screenshot: () => this.session.screenshot(),
          snapshot: () => this.session.snapshot(),
        },
        audit,
      );
      const retargeted = target === null ? null : withTarget(current, target);
      if (retargeted) ({ step: current, receipt } = await exec(retargeted));
    }
    if (this.#hooks.has("afterAction")) {
      const retry = await this.#hooks.afterAction(current, receipt, audit);
      if (retry) ({ receipt } = await exec(retry));
    }
    if (receipt.effect !== "refused") {
      const handoff = await this.#gate(receipt.handoff, receipt.title, audit);
      if (handoff) receipt.handoff = handoff;
    }
    if (audit.length > 0) receipt.hooks = audit;
    return receipt;
  }

  /**
   * An unspent one-shot dialog accept armed when `op` began never outlives it: if a hook, exclusive
   * controller or failed hook sync stopped it before the runtime ran, that accept (and only that one) expires.
   */
  async #spendingOneShot<T>(op: () => Promise<T>): Promise<T> {
    const armed = this.runtime.armedOneShotDialogGen();
    try {
      return await op();
    } finally {
      if (armed !== null && this.runtime.armedOneShotDialogGen() === armed) {
        await this.runtime
          .expireOneShotDialog(armed)
          .catch((error) => debuglog("belljar")("session-actions: one-shot dialog expiry failed: %O", error));
      }
    }
  }

  async act(step: Contracts.ActionStep, options?: Contracts.ActOptions): Promise<Contracts.ActReceipt> {
    this.access.assertOpen();
    return this.#spendingOneShot(() => this.#act(step, options));
  }

  async #act(step: Contracts.ActionStep, options?: Contracts.ActOptions): Promise<Contracts.ActReceipt> {
    await this.#awaitHookSync();
    const receipt = this.access.baton
      ? refusedActReceipt(this.session.lease, step, "controller_busy", "an exclusive controller is attached")
      : this.#hooks.isEmpty
        ? await this.runtime.act(step, options)
        : await this.#hookedAct(step, options);
    return throwIfRefused(receipt, receipt.error, options?.throwOnRefusal);
  }

  /** Hooks: `beforeAction` vets every step up front (any deny refuses the batch); `onGate` runs after. */
  async run(
    steps: readonly Contracts.ActionStep[],
    options?: Contracts.BatchRunOptions,
  ): Promise<Contracts.BatchActionReceipt> {
    this.access.assertOpen();
    return this.#spendingOneShot(() => this.#run(steps, options));
  }

  async #run(
    steps: readonly Contracts.ActionStep[],
    options?: Contracts.BatchRunOptions,
  ): Promise<Contracts.BatchActionReceipt> {
    await this.#awaitHookSync();
    if (this.access.baton) {
      const busy = refusedBatchReceipt(
        this.session.lease,
        "controller_busy",
        "an exclusive controller is attached",
      );
      return throwIfRefused(busy, busy.detail, options?.throwOnRefusal);
    }
    if (this.#hooks.isEmpty) return this.runtime.run(steps, options);
    const audit: Contracts.HookAuditEntry[] = [];
    const vetted: Contracts.ActionStep[] = [];
    for (const step of steps) {
      const verdict = await this.#hooks.beforeAction(step, audit);
      if (verdict.kind === "deny") {
        const denied = {
          ...refusedBatchReceipt(this.session.lease, "hook_denied", verdict.reason),
          hooks: audit,
        };
        return throwIfRefused(denied, denied.detail, options?.throwOnRefusal);
      }
      vetted.push(verdict.step);
    }
    const receipt = await this.runtime.run(vetted, { ...options, throwOnRefusal: false });
    if (receipt.effect !== "refused") {
      const handoff = await this.#gate(receipt.handoff, receipt.title, audit);
      if (handoff) receipt.handoff = handoff;
    }
    if (audit.length > 0) receipt.hooks = audit;
    return throwIfRefused(receipt, receipt.detail, options?.throwOnRefusal);
  }

  /** With hooks registered, script page ops go through this session's hooked `goto`/`act`/`run`. */
  async script<T = unknown>(
    code: string,
    options?: Contracts.ScriptOptions,
  ): Promise<Contracts.ScriptResult<T>> {
    await this.ready();
    if (this.#hooks.isEmpty) return this.runtime.script<T>(code, options);
    return executeSandboxedScript<T>(
      {
        goto: (url, opts) => this.goto(url, { ...opts, throwOnRefusal: false }),
        snapshot: (opts) => this.session.snapshot(opts),
        act: (step, opts) => this.act(step, opts),
        run: (steps, opts) => this.run(steps, opts),
        detectHandoff: () => this.session.detectHandoff(),
      },
      code,
      { ...options, capability: this.#control.capability },
    );
  }
}
