import { randomUUID } from "node:crypto";
import {
  type AcquireResult,
  type BootMode,
  type BrowserControl,
  type CapacityV1,
  type ChromeDisplayMode,
  type ChromeGraphicsMode,
  type ControlAttachOptions,
  type ControlCapability,
  type ExfilAttemptEvent,
  HostAdmissionController,
  type HostAdmissionOptions,
  type HostAdmissionSnapshot,
  IncompleteCloseError,
  type IsolationClass,
  type IssueControlTokenOptions,
  type LeaseProvider,
  type LeaseStatus,
  type PendingLease,
  type ReadinessReceipt,
  type ReadyLease,
  type ReadyResult,
  type RenderProfile,
  type RetirementReason,
  type RetirementReceipt,
  type ScopedControlToken,
  type SessionSpec,
  UnconfirmedProcessExitError,
  type UpstreamProxyConfig,
} from "@belljar/contracts";
import { type CdpSendOptions, createPipeTransport, QuietCdpClient } from "./cdp.ts";
import {
  assertSafeChromeExtraArgs,
  buildPersonaUserAgent,
  type ChromeBinaryInfo,
  inspectChromeBinary,
  type LaunchedChrome,
  launchChromeProcess,
} from "./chrome.ts";
import { HostEgressBroker, type SecretVault } from "./egress.ts";
import {
  applyCoherentIdentity,
  buildCoherentIdentity,
  type CoherentIdentity,
  detectHostTimeZone,
  extractFullBrowserVersion,
  installWorkerIdentityAutoAttach,
} from "./identity.ts";
import {
  capacityFromAdmission,
  LeaseCustody,
  type LeaseRecordBase,
  refuseAcquire,
  singleFlightTeardown,
} from "./lease-custody.ts";

interface BrowserSlot {
  readonly id: string;
  readonly chrome: LaunchedChrome;
  readonly cdp: QuietCdpClient;
  readonly broker: HostEgressBroker;
  readonly browserVersion: string;
  readonly rawUserAgent: string;
  readonly renderKey: string;
  admissionSlotId: string;
  initialSessionId: string | null;
  initialTargetId: string | null;
  initialMainFrameId: string | null;
  ownerPrincipalId: string | null;
  reusable: boolean;
  destroyPromise?: Promise<number>;
}

interface OrphanedChromeCleanup {
  readonly id: string;
  readonly chrome: LaunchedChrome;
  readonly cdp?: QuietCdpClient;
  readonly broker: HostEgressBroker;
  readonly admissionSlotId?: string;
  destroyPromise?: Promise<number>;
}

interface ActiveLeaseRecord extends LeaseRecordBase {
  activeAdmissionId: string;
  slot?: BrowserSlot;
  preclaimedSlot?: BrowserSlot;
  preclaimedBootMode?: BootMode;
  unreapedCleanup?: OrphanedChromeCleanup;
  sessionId?: string;
  browserContextId?: string;
  preEnabled?: boolean;
  initialMainFrameId?: string;
  identity?: CoherentIdentity;
  slotAbortController?: AbortController;
  pendingCreateSlot?: Promise<void>;
}

export interface LocalLeaseProviderOptions {
  executablePath?: string;
  warmPoolSize?: number;
  maxConcurrent?: number;
  defaultRenderProfile?: RenderProfile;
  defaultSpkiPins?: string[];
  graphicsMode?: ChromeGraphicsMode;
  displayMode?: ChromeDisplayMode;
  /** Optional non-reserved Chrome switches (validated by `assertSafeChromeExtraArgs`), e.g. for patched binaries. */
  extraChromeArgs?: readonly string[];
  controlTokenTtlMs?: number;
  slotStartupTimeoutMs?: number;
  admission?: HostAdmissionController | HostAdmissionOptions;
  upstreamProxy?: UpstreamProxyConfig;
  fallbackUpstreamProxies?: readonly UpstreamProxyConfig[];
  secretVault?: SecretVault;
  onExfilAttempt?: (event: ExfilAttemptEvent) => void;
  /**
   * Opt-in SIGINT/SIGTERM cleanup (default: `false`).
   * When enabled, closes active browsers on signal and re-raises the signal via `process.kill(process.pid, signal)`
   * so default process termination is never swallowed.
   */
  handleSignals?: boolean;
}

function makeRenderKey(
  profile: RenderProfile,
  spkiPins?: readonly string[],
  graphicsMode?: ChromeGraphicsMode,
  displayMode?: ChromeDisplayMode,
  extraChromeArgs?: readonly string[],
): string {
  return JSON.stringify({
    mode: displayMode === "xvfb" ? "xvfb" : displayMode === "headless" ? "headless-new" : profile.mode,
    graphicsMode: graphicsMode ?? "default",
    locale: profile.locale ?? "en-US",
    ...(profile.acceptLanguage ? { acceptLanguage: profile.acceptLanguage } : {}),
    timeZone: profile.timeZone ?? detectHostTimeZone(),
    spkiPins: [...(spkiPins ?? [])].sort(),
    viewport: profile.viewport ?? { width: 1280, height: 720 },
    ...(profile.screen ? { screen: profile.screen } : {}),
    ...(profile.windowPosition ? { windowPosition: profile.windowPosition } : {}),
    ...(profile.mobile ? { mobile: true } : {}),
    ...(profile.platform
      ? {
          platformOs: profile.platform.os,
          ...(profile.platform.userAgentTemplate ? { uaTpl: profile.platform.userAgentTemplate } : {}),
        }
      : {}),
    ...(extraChromeArgs && extraChromeArgs.length > 0 ? { extraChromeArgs: [...extraChromeArgs] } : {}),
  });
}

export class LocalLeaseProvider implements LeaseProvider {
  private readonly binaryInfo: ChromeBinaryInfo;
  private readonly warmPoolSize: number;
  private readonly maxConcurrent: number;
  private readonly defaultRenderProfile: RenderProfile;
  private readonly defaultSpkiPins: readonly string[];
  private readonly graphicsMode?: ChromeGraphicsMode;
  private readonly displayMode?: ChromeDisplayMode;
  private readonly extraChromeArgs: readonly string[];
  private readonly slotStartupTimeoutMs: number;
  private readonly admission: HostAdmissionController;
  private readonly upstreamProxy?: UpstreamProxyConfig;
  private readonly fallbackUpstreamProxies?: readonly UpstreamProxyConfig[];
  private readonly secretVault?: SecretVault;
  private readonly onExfilAttempt?: (event: ExfilAttemptEvent) => void;
  private readonly custody: LeaseCustody<ActiveLeaseRecord>;
  private readonly shutdownAbortController = new AbortController();

  private readonly warmSlots: BrowserSlot[] = [];
  private readonly principalReusableSlots = new Map<string, BrowserSlot>();
  private readonly inFlightWarmups = new Set<Promise<void>>();
  private readonly unreapedCleanups = new Set<OrphanedChromeCleanup>();
  private readonly trackedPids = new Set<number>();

  private refillDisabled = false;
  private closing = false;
  private closed = false;
  #closePromise: Promise<void> | null = null;
  private readonly sigintHandler?: () => void;
  private readonly sigtermHandler?: () => void;

  constructor(options: LocalLeaseProviderOptions = {}) {
    this.binaryInfo = inspectChromeBinary(options.executablePath);
    this.warmPoolSize = Math.max(0, options.warmPoolSize ?? 2);
    this.maxConcurrent = Math.max(1, options.maxConcurrent ?? 8);
    this.defaultRenderProfile = options.defaultRenderProfile ?? {
      mode: "headless-new",
      viewport: { width: 1280, height: 720 },
      locale: "en-US",
    };
    this.defaultSpkiPins = [...(options.defaultSpkiPins ?? [])];
    this.graphicsMode = options.graphicsMode;
    this.displayMode = options.displayMode;
    this.extraChromeArgs = options.extraChromeArgs ? [...options.extraChromeArgs] : [];
    if (this.extraChromeArgs.length > 0) {
      assertSafeChromeExtraArgs(this.extraChromeArgs);
    }
    this.custody = new LeaseCustody<ActiveLeaseRecord>(
      {
        fence: (record, leaseId, reason) => this.fenceSlot(record, leaseId, reason),
        release: (record, reason) => this.retireSlot(record, reason),
      },
      options.controlTokenTtlMs,
    );
    this.slotStartupTimeoutMs = Math.max(50, options.slotStartupTimeoutMs ?? 15_000);
    this.upstreamProxy = options.upstreamProxy;
    this.fallbackUpstreamProxies = options.fallbackUpstreamProxies;
    this.secretVault = options.secretVault;
    this.onExfilAttempt = options.onExfilAttempt;

    if (options.admission instanceof HostAdmissionController) {
      this.admission = options.admission;
    } else if (options.admission) {
      this.admission = new HostAdmissionController({
        maxActiveSlots: this.maxConcurrent,
        ...options.admission,
      });
    } else {
      const minMem = Math.ceil((this.maxConcurrent * 1_229 + this.warmPoolSize * 461) / 0.8);
      const minCores = Math.ceil((this.maxConcurrent * 0.45 + this.warmPoolSize * 0.01) / 0.7);
      this.admission = new HostAdmissionController({
        hostMemoryMiB: Math.max(65_536, minMem),
        hostPhysicalCores: Math.max(8, minCores),
        maxActiveSlots: this.maxConcurrent,
        maxConcurrentRefills: Math.max(2, this.warmPoolSize),
      });
    }

    if (options.handleSignals === true) {
      const makeSignalHandler = (signal: "SIGINT" | "SIGTERM") => () => {
        if (this.sigintHandler) process.off("SIGINT", this.sigintHandler);
        if (this.sigtermHandler) process.off("SIGTERM", this.sigtermHandler);
        void this.close().finally(() => {
          try {
            process.kill(process.pid, signal);
          } catch {
            // ignore
          }
        });
      };
      this.sigintHandler = makeSignalHandler("SIGINT");
      this.sigtermHandler = makeSignalHandler("SIGTERM");
      process.once("SIGINT", this.sigintHandler);
      process.once("SIGTERM", this.sigtermHandler);
    }
  }

  get engineInfo(): ChromeBinaryInfo {
    return this.binaryInfo;
  }

  get warmCount(): number {
    return this.warmSlots.length;
  }

  get liveTrackedPids(): number[] {
    return [...this.trackedPids];
  }

  getAdmissionSnapshot(): HostAdmissionSnapshot {
    return this.admission.getAdmissionSnapshot();
  }

  stopRefill(): void {
    this.refillDisabled = true;
  }

  getLeaseStatus(leaseId: string): LeaseStatus | undefined {
    return this.custody.getLeaseStatus(leaseId);
  }

  evictRetiredLeases(olderThanMs?: number, maxRetained?: number): number {
    return this.custody.evictRetiredLeases(olderThanMs, maxRetained);
  }

  getCapacity(
    nodeId: string,
    bootId: string,
    state: "accepting" | "draining" | "unhealthy" = this.closed || this.closing || this.refillDisabled
      ? "draining"
      : "accepting",
  ): CapacityV1 {
    return capacityFromAdmission(this.admission.getAdmissionSnapshot(), {
      nodeId,
      bootId,
      state,
      engineDigest: this.binaryInfo.digest,
      isolation: "process_single_use",
      renderModes:
        this.displayMode === "xvfb"
          ? ["xvfb"]
          : this.displayMode === "headless"
            ? ["headless-new"]
            : ["headless-new", "headed", "xvfb"],
      warmSlots: this.warmSlots.length,
      maxConcurrent: this.maxConcurrent,
    });
  }

  async warmup(
    profile: RenderProfile = this.defaultRenderProfile,
    count = this.warmPoolSize,
    spkiPins: readonly string[] = this.defaultSpkiPins,
  ): Promise<void> {
    if (this.closed || this.closing || this.refillDisabled || count <= 0) return;
    const key = makeRenderKey(profile, spkiPins, this.graphicsMode, this.displayMode, this.extraChromeArgs);
    const existing = this.warmSlots.filter((s) => s.renderKey === key).length;
    const needed = Math.max(0, count - existing);
    const tasks: Promise<void>[] = [];
    for (let i = 0; i < needed; i++) {
      const task = this.spawnWarmSlot(profile, spkiPins);
      const tracked = task.catch(() => {
        // Explicit caller observes rejection via `task`; close() only waits for settlement.
      });
      this.inFlightWarmups.add(tracked);
      void tracked.finally(() => this.inFlightWarmups.delete(tracked));
      tasks.push(task);
    }
    await Promise.all(tasks);
  }

  private scheduleReplenish(
    profile: RenderProfile,
    spkiPins: readonly string[] = this.defaultSpkiPins,
  ): void {
    if (this.closed || this.closing || this.refillDisabled || this.warmPoolSize <= 0) return;
    const key = makeRenderKey(profile, spkiPins, this.graphicsMode, this.displayMode, this.extraChromeArgs);
    const existing = this.warmSlots.filter((s) => s.renderKey === key).length;
    if (existing + this.inFlightWarmups.size >= this.warmPoolSize) return;
    const task = this.spawnWarmSlot(profile, spkiPins).catch(() => {
      // ignore background warmup failure on shutdown
    });
    this.inFlightWarmups.add(task);
    void task.finally(() => this.inFlightWarmups.delete(task));
  }

  private slotToOrphanCleanup(slot: BrowserSlot, admissionSlotId?: string): OrphanedChromeCleanup {
    return {
      id: slot.id,
      chrome: slot.chrome,
      cdp: slot.cdp,
      broker: slot.broker,
      ...(admissionSlotId ? { admissionSlotId } : {}),
    };
  }

  private async spawnWarmSlot(
    profile: RenderProfile,
    spkiPins: readonly string[] = this.defaultSpkiPins,
  ): Promise<void> {
    if (this.closed || this.closing || this.refillDisabled) return;
    const adm = this.admission.tryAdmitWarmRefill();
    if (!adm.admitted || !adm.slotId) {
      return;
    }
    const admissionSlotId = adm.slotId;
    let retainedOrphan: OrphanedChromeCleanup | undefined;
    try {
      const slot = await this.createSlot(profile, {
        deadlineMs: Date.now() + this.slotStartupTimeoutMs,
        signal: this.shutdownAbortController.signal,
        admissionSlotId,
        retainAdmissionOnFailure: true,
        spkiPins,
        onUnreaped: (cleanup) => {
          retainedOrphan = cleanup;
          this.unreapedCleanups.add(cleanup);
        },
      });
      if (this.closed || this.closing) {
        try {
          await this.destroySlot(slot);
          this.admission.releaseSlot(admissionSlotId);
        } catch (destroyError) {
          const orphan = this.slotToOrphanCleanup(slot, admissionSlotId);
          retainedOrphan = orphan;
          this.unreapedCleanups.add(orphan);
          throw destroyError;
        }
        return;
      }
      this.admission.markWarmReady(admissionSlotId);
      this.warmSlots.push(slot);
    } catch (error) {
      if (!retainedOrphan) {
        this.admission.releaseSlot(admissionSlotId);
      }
      throw error;
    }
  }

  private async createSlot(
    profile: RenderProfile,
    options: {
      deadlineMs?: number;
      signal?: AbortSignal;
      admissionSlotId?: string;
      retainAdmissionOnFailure?: boolean;
      spkiPins?: readonly string[];
      onUnreaped?: (cleanup: OrphanedChromeCleanup) => void;
    } = {},
  ): Promise<BrowserSlot> {
    const startupDeadline = options.deadlineMs ?? Date.now() + this.slotStartupTimeoutMs;
    const nextSendOptions = (): CdpSendOptions => ({
      timeoutMs: Math.max(0, startupDeadline - Date.now()),
      ...(options.signal ? { signal: options.signal } : {}),
    });

    if (options.signal?.aborted) {
      throw options.signal.reason instanceof Error
        ? options.signal.reason
        : new Error("Slot creation aborted before launch");
    }
    if (startupDeadline <= Date.now()) {
      throw new Error("Slot creation deadline already expired");
    }

    const broker = await HostEgressBroker.start(
      this.upstreamProxy || this.fallbackUpstreamProxies?.length || this.secretVault || this.onExfilAttempt
        ? {
            ...(this.upstreamProxy ? { upstreamProxy: this.upstreamProxy } : {}),
            ...(this.fallbackUpstreamProxies?.length
              ? { fallbackUpstreamProxies: this.fallbackUpstreamProxies }
              : {}),
            ...(this.secretVault ? { secretVault: this.secretVault } : {}),
            ...(this.onExfilAttempt ? { onExfilAttempt: this.onExfilAttempt } : {}),
          }
        : undefined,
    );
    if (options.signal?.aborted || startupDeadline <= Date.now()) {
      await broker.close();
      throw options.signal?.aborted
        ? options.signal.reason instanceof Error
          ? options.signal.reason
          : new Error("Slot creation aborted")
        : new Error("Slot creation deadline expired");
    }

    // Broker starts with NO binding (DENY ALL) so Chrome makes zero external calls while warm.
    const spkiPins = options.spkiPins && options.spkiPins.length > 0 ? [...options.spkiPins] : undefined;
    const chrome = launchChromeProcess({
      executablePath: this.binaryInfo.executablePath,
      renderProfile: profile,
      proxyPort: broker.port,
      userAgent: buildPersonaUserAgent(this.binaryInfo.major, profile),
      ...(this.graphicsMode ? { graphicsMode: this.graphicsMode } : {}),
      ...(this.displayMode ? { displayMode: this.displayMode } : {}),
      ...(spkiPins ? { spkiPins } : {}),
      ...(this.extraChromeArgs.length > 0 ? { extraArgs: [...this.extraChromeArgs] } : {}),
    });
    this.trackedPids.add(chrome.pid);
    void chrome.exited.then(() => {
      this.trackedPids.delete(chrome.pid);
    });

    const transport = createPipeTransport(chrome.writePipe, chrome.readPipe);
    const cdp = new QuietCdpClient(transport);

    try {
      const version = await cdp.send<{ product: string; userAgent: string }>(
        "Browser.getVersion",
        undefined,
        nextSendOptions(),
      );
      const targets = await cdp.send<{
        targetInfos: Array<{ targetId: string; type: string; url: string }>;
      }>("Target.getTargets", undefined, nextSendOptions());

      let pageTarget = targets.targetInfos.find((t) => t.type === "page");
      if (!pageTarget) {
        const created = await cdp.send<{ targetId: string }>(
          "Target.createTarget",
          {
            url: "about:blank",
          },
          nextSendOptions(),
        );
        pageTarget = { targetId: created.targetId, type: "page", url: "about:blank" };
      }

      const attached = await cdp.send<{ sessionId: string }>(
        "Target.attachToTarget",
        {
          targetId: pageTarget.targetId,
          flatten: true,
        },
        nextSendOptions(),
      );

      // Warm the renderer process off the caller's critical path (still NEVER calling Runtime.enable!).
      const warmOpts = nextSendOptions();
      const [, , frameTree] = await Promise.all([
        cdp.send("Page.enable", undefined, attached.sessionId, warmOpts),
        cdp.send("Network.enable", { maxPostDataSize: 0 }, attached.sessionId, warmOpts),
        cdp.send<{ frameTree: { frame: { id: string } } }>(
          "Page.getFrameTree",
          undefined,
          attached.sessionId,
          warmOpts,
        ),
      ]);

      const browserVersion = extractFullBrowserVersion(version.product) || this.binaryInfo.version;

      const slotId = randomUUID();
      return {
        id: slotId,
        chrome,
        cdp,
        broker,
        browserVersion,
        rawUserAgent: version.userAgent,
        renderKey: makeRenderKey(
          profile,
          spkiPins,
          this.graphicsMode,
          this.displayMode,
          this.extraChromeArgs,
        ),
        admissionSlotId: options.admissionSlotId ?? slotId,
        initialSessionId: attached.sessionId,
        initialTargetId: pageTarget.targetId,
        initialMainFrameId: frameTree.frameTree.frame.id,
        ownerPrincipalId: null,
        reusable: false,
      };
    } catch (error) {
      broker.revoke();
      cdp.close();
      const reapRes = await chrome.killAndReap().catch(() => ({ exited: false }));
      if (reapRes && reapRes.exited === false) {
        const cleanup: OrphanedChromeCleanup = {
          id: randomUUID(),
          chrome,
          cdp,
          broker,
          ...(options.retainAdmissionOnFailure && options.admissionSlotId
            ? { admissionSlotId: options.admissionSlotId }
            : {}),
        };
        if (options.onUnreaped) {
          options.onUnreaped(cleanup);
        } else {
          this.unreapedCleanups.add(cleanup);
        }
        throw new UnconfirmedProcessExitError(
          "chrome",
          chrome.pid,
          `chrome process (pid=${chrome.pid}) did not confirm exit during startup cleanup after: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
      await broker.close();
      this.trackedPids.delete(chrome.pid);
      throw error;
    }
  }

  private destroyUnreapedChrome(entry: OrphanedChromeCleanup): Promise<number> {
    return singleFlightTeardown(entry, async () => {
      entry.broker.revoke();
      entry.cdp?.close();
      const pid = entry.chrome.pid;
      const reapRes = await entry.chrome.killAndReap();
      if (reapRes && reapRes.exited === false) {
        throw new UnconfirmedProcessExitError("chrome", pid);
      }
      await entry.broker.close();
      this.trackedPids.delete(pid);
      if (entry.admissionSlotId) {
        this.admission.releaseSlot(entry.admissionSlotId);
      }
      this.unreapedCleanups.delete(entry);
      return pid;
    });
  }

  private destroySlot(slot: BrowserSlot): Promise<number> {
    return singleFlightTeardown(slot, async () => {
      slot.broker.revoke();
      slot.cdp.close();
      const pid = slot.chrome.pid;
      const reapRes = await slot.chrome.killAndReap();
      if (reapRes && reapRes.exited === false) {
        throw new UnconfirmedProcessExitError("chrome", pid);
      }
      await slot.broker.close();
      this.trackedPids.delete(pid);
      return pid;
    });
  }

  async acquire(spec: SessionSpec, requestId: string, deadlineMs: number): Promise<AcquireResult> {
    const window = this.custody.window(spec, requestId, deadlineMs, {
      closed: this.closed || this.closing,
      maxConcurrent: this.maxConcurrent,
    });
    if (!window.ok) return window.refusal;

    const leaseId = randomUUID();
    const effectiveSpkiPins = spec.egressPolicy.spkiPins ?? this.defaultSpkiPins;
    const renderKey = makeRenderKey(
      spec.renderProfile,
      effectiveSpkiPins,
      this.graphicsMode,
      this.displayMode,
      this.extraChromeArgs,
    );
    let preclaimedSlot: BrowserSlot | undefined;
    let preclaimedBootMode: BootMode | undefined;

    if (spec.reusePrincipalSlot) {
      const reusable = this.principalReusableSlots.get(spec.principalId);
      if (reusable && reusable.renderKey === renderKey && !reusable.cdp.isClosed) {
        const adm = this.admission.promoteWarmToActive(reusable.admissionSlotId, leaseId);
        if (!adm.admitted) {
          return refuseAcquire(requestId, adm.reason ?? "host_capacity_refused", 250);
        }
        this.principalReusableSlots.delete(spec.principalId);
        reusable.admissionSlotId = leaseId;
        preclaimedSlot = reusable;
        preclaimedBootMode = "same_principal_reuse";
      }
    }

    if (!preclaimedSlot) {
      const warmIdx = this.warmSlots.findIndex(
        (candidate) => candidate.renderKey === renderKey && !candidate.cdp.isClosed,
      );
      const candidate = warmIdx !== -1 ? this.warmSlots[warmIdx] : undefined;
      if (candidate) {
        const adm = this.admission.promoteWarmToActive(candidate.admissionSlotId, leaseId);
        if (!adm.admitted) {
          return refuseAcquire(requestId, adm.reason ?? "host_capacity_refused", 250);
        }
        this.warmSlots.splice(warmIdx, 1);
        candidate.admissionSlotId = leaseId;
        preclaimedSlot = candidate;
        preclaimedBootMode = "warm_pool";
      } else {
        const adm = this.admission.tryAdmitActive(leaseId);
        if (!adm.admitted) {
          return refuseAcquire(requestId, adm.reason ?? "host_capacity_refused", 250);
        }
      }
    }

    return this.custody.track(leaseId, {
      ...this.custody.newRecord(leaseId, spec, requestId, window),
      activeAdmissionId: leaseId,
      ...(preclaimedSlot ? { preclaimedSlot, preclaimedBootMode } : {}),
    });
  }

  async ready(lease: PendingLease): Promise<ReadyResult> {
    const record = this.custody.require(lease.leaseId);

    const readyStartPerf = performance.now();
    const queueMs = Math.max(0, Math.round(Date.now() - lease.acquiredAtMs));

    record.machine.transition("allocated", lease.generation);

    const allocStart = performance.now();
    const effectiveSpkiPins = record.spec.egressPolicy.spkiPins ?? this.defaultSpkiPins;
    const renderKey = makeRenderKey(
      record.spec.renderProfile,
      effectiveSpkiPins,
      this.graphicsMode,
      this.displayMode,
      this.extraChromeArgs,
    );
    let slot: BrowserSlot | undefined;
    let bootMode: BootMode = "cold_spawn";
    let isolationClass: IsolationClass = "process_single_use";

    try {
      if (record.preclaimedSlot && !record.preclaimedSlot.cdp.isClosed) {
        slot = record.preclaimedSlot;
        record.slot = slot;
        record.preclaimedSlot = undefined;
        bootMode = record.preclaimedBootMode ?? "warm_pool";
        record.preclaimedBootMode = undefined;
        isolationClass =
          bootMode === "same_principal_reuse" ? "context_same_principal" : "process_single_use";
      } else if (record.preclaimedSlot) {
        const staleSlot = record.preclaimedSlot;
        record.slot = staleSlot;
        record.preclaimedSlot = undefined;
        record.preclaimedBootMode = undefined;
        await this.destroySlot(staleSlot);
        if (record.slot === staleSlot) {
          record.slot = undefined;
        }
      }

      if (!slot && record.spec.reusePrincipalSlot) {
        const reusable = this.principalReusableSlots.get(record.spec.principalId);
        if (reusable && reusable.renderKey === renderKey && !reusable.cdp.isClosed) {
          this.principalReusableSlots.delete(record.spec.principalId);
          this.admission.releaseSlot(reusable.admissionSlotId);
          reusable.admissionSlotId = lease.leaseId;
          slot = reusable;
          record.slot = slot;
          bootMode = "same_principal_reuse";
          isolationClass = "context_same_principal";
        }
      }

      if (!slot) {
        const warmIdx = this.warmSlots.findIndex(
          (candidate) => candidate.renderKey === renderKey && !candidate.cdp.isClosed,
        );
        const warmSlot = warmIdx !== -1 ? this.warmSlots.splice(warmIdx, 1)[0] : undefined;
        if (warmSlot) {
          this.admission.releaseSlot(warmSlot.admissionSlotId);
          warmSlot.admissionSlotId = lease.leaseId;
          slot = warmSlot;
          record.slot = slot;
          bootMode = "warm_pool";
          isolationClass = "process_single_use";
        } else {
          const abortController = new AbortController();
          record.slotAbortController = abortController;
          const createPromise = this.createSlot(record.spec.renderProfile, {
            deadlineMs: Math.min(record.spec.deadlineMs, Date.now() + this.slotStartupTimeoutMs),
            signal: abortController.signal,
            admissionSlotId: lease.leaseId,
            spkiPins: effectiveSpkiPins,
            onUnreaped: (cleanup) => {
              record.unreapedCleanup = cleanup;
            },
          });
          record.pendingCreateSlot = createPromise.then(
            (created) => {
              if (!record.slot) {
                record.slot = created;
              }
            },
            () => {},
          );
          let created: BrowserSlot;
          try {
            created = await createPromise;
          } finally {
            record.slotAbortController = undefined;
            record.pendingCreateSlot = undefined;
          }
          if (!record.slot) {
            record.slot = created;
          }
          if (record.endingPromise || record.machine.state !== "allocated" || this.closed || this.closing) {
            throw new Error(`Lease ${lease.leaseId} ended concurrently during slot allocation`);
          }
          slot = created;
          bootMode = "cold_spawn";
          isolationClass = "process_single_use";
        }
      }

      slot.ownerPrincipalId = record.spec.principalId;
      slot.reusable = Boolean(record.spec.reusePrincipalSlot);
      record.slot = slot;
      const allocateMs = Math.round(performance.now() - allocStart);

      // Generation-fenced rebind gate: advances generation before binding egress authority!
      const rebindStart = performance.now();
      const generation = record.machine.transition("rebinding", lease.generation);
      slot.broker.bind(lease.leaseId, generation, record.spec.egressPolicy, record.spec.upstreamProxy);
      const rebindMs = Math.round(performance.now() - rebindStart);

      const contextStart = performance.now();
      let sessionId: string;
      let browserContextId: string | undefined;
      let preEnabled = false;
      let initialMainFrameId: string | undefined;

      if (bootMode === "same_principal_reuse" || record.spec.reusePrincipalSlot || !slot.initialSessionId) {
        const ctx = await slot.cdp.send<{ browserContextId: string }>("Target.createBrowserContext");
        browserContextId = ctx.browserContextId;
        const target = await slot.cdp.send<{ targetId: string }>("Target.createTarget", {
          url: "about:blank",
          browserContextId,
        });
        const attached = await slot.cdp.send<{ sessionId: string }>("Target.attachToTarget", {
          targetId: target.targetId,
          flatten: true,
        });
        sessionId = attached.sessionId;
      } else {
        // Fresh single-use process: reuse the pristine never-navigated blank target directly for minimal latency!
        sessionId = slot.initialSessionId;
        initialMainFrameId = slot.initialMainFrameId ?? undefined;
        slot.initialSessionId = null;
        slot.initialMainFrameId = null;
        preEnabled = true;
      }

      const identity = buildCoherentIdentity(
        slot.browserVersion,
        slot.rawUserAgent,
        record.spec.renderProfile,
      );
      const [, workerAutoAttachOff] = await Promise.all([
        applyCoherentIdentity(slot.cdp, sessionId, identity, record.spec.renderProfile),
        installWorkerIdentityAutoAttach(slot.cdp, sessionId, identity, record.spec.renderProfile),
      ]);
      record.workerAutoAttachOff = workerAutoAttachOff;
      const contextMs = Math.round(performance.now() - contextStart);

      if (record.endingPromise || record.machine.state !== "rebinding" || this.closed || this.closing) {
        throw new Error(`Lease ${lease.leaseId} ended concurrently during readiness setup`);
      }

      record.sessionId = sessionId;
      record.browserContextId = browserContextId;
      record.preEnabled = preEnabled;
      record.initialMainFrameId = initialMainFrameId;
      record.identity = identity;

      const now = Date.now();
      const totalReadyMs = Math.round(performance.now() - readyStartPerf);
      const receipt: ReadinessReceipt = {
        leaseId: lease.leaseId,
        generation,
        bootMode,
        isolationClass,
        engineVersion: slot.browserVersion,
        engineDigest: this.binaryInfo.digest,
        reboundAtMs: now,
        phases: {
          queueMs,
          allocateMs,
          rebindMs,
          contextMs,
          totalReadyMs,
        },
      };
      const result = this.custody.issueReady(lease, record, generation, now, receipt);
      this.scheduleReplenish(record.spec.renderProfile, effectiveSpkiPins);
      return result;
    } catch (error) {
      if (slot && !record.slot) {
        record.slot = slot;
      }
      await this.custody.retireFailedReady(
        lease.leaseId,
        record,
        () =>
          record.slot !== undefined ||
          record.preclaimedSlot !== undefined ||
          record.unreapedCleanup !== undefined,
      );
      throw error;
    }
  }

  issueControlToken(
    leaseId: string,
    generation: number,
    options: IssueControlTokenOptions,
  ): ScopedControlToken {
    return this.custody.issueControlToken(leaseId, generation, options);
  }

  revokeControlToken(leaseId: string, tokenIdOrHash: string): boolean {
    return this.custody.revokeControlToken(leaseId, tokenIdOrHash);
  }

  openControl(
    lease: ReadyLease,
    capability: ControlCapability,
    options: ControlAttachOptions = {},
  ): Promise<BrowserControl> {
    return this.custody.attachControl(lease, capability, options, (record) => {
      if (!record.slot || !record.sessionId) {
        throw new Error(`Lease ${lease.leaseId} has no attached browser slot`);
      }
      return {
        cdp: record.slot.cdp,
        sessionId: record.sessionId,
        preEnabled: record.preEnabled,
        initialMainFrameId: record.initialMainFrameId,
        broker: record.slot.broker,
        userAgent: record.identity?.userAgent ?? record.slot.rawUserAgent,
        renderProfile: record.spec.renderProfile,
        ...(record.identity ? { identity: record.identity } : {}),
        ...(this.secretVault ? { secretVault: this.secretVault } : {}),
        ...(this.onExfilAttempt ? { onExfilAttempt: this.onExfilAttempt } : {}),
      };
    });
  }

  revokeLease(leaseId: string, generation: number): void {
    const record = this.custody.revoke(leaseId, generation);
    if (!record) return;
    record.slotAbortController?.abort(new Error(`Lease ${leaseId} revoked`));
    record.slotAbortController = undefined;
    const slot = record.slot ?? record.preclaimedSlot;
    if (slot) {
      slot.broker.revoke();
      slot.cdp.close();
    }
  }

  end(leaseId: string, generation: number, reason: RetirementReason): Promise<RetirementReceipt> {
    return this.custody.end(leaseId, generation, reason);
  }

  private async fenceSlot(
    record: ActiveLeaseRecord,
    leaseId: string,
    reason: RetirementReason,
  ): Promise<void> {
    record.slotAbortController?.abort(new Error(`Lease ${leaseId} ended (${reason})`));
    record.slotAbortController = undefined;
    if (record.pendingCreateSlot) {
      await record.pendingCreateSlot;
      record.pendingCreateSlot = undefined;
    }
  }

  private async retireSlot(record: ActiveLeaseRecord, reason: RetirementReason): Promise<number | undefined> {
    let reapedPid: number | undefined;
    const slot = record.slot ?? record.preclaimedSlot;
    let retainedAsWarm = false;

    if (slot) {
      slot.broker.revoke();
      const canRetainForSamePrincipal =
        !this.closed &&
        !this.closing &&
        slot.reusable &&
        reason !== "engine_crash" &&
        reason !== "egress_violation" &&
        reason !== "pool_shutdown" &&
        !slot.cdp.isClosed &&
        slot.ownerPrincipalId === record.spec.principalId &&
        !this.principalReusableSlots.has(record.spec.principalId);

      if (canRetainForSamePrincipal && record.browserContextId) {
        const demoted = this.admission.demoteActiveToWarm(record.activeAdmissionId, slot.id);
        if (demoted.admitted && demoted.slotId) {
          record.activeAdmissionId = demoted.slotId;
          slot.admissionSlotId = demoted.slotId;
          try {
            await slot.cdp.send("Target.disposeBrowserContext", {
              browserContextId: record.browserContextId,
            });
            this.principalReusableSlots.set(record.spec.principalId, slot);
            retainedAsWarm = true;
          } catch {
            reapedPid = await this.destroySlot(slot);
          }
        } else {
          reapedPid = await this.destroySlot(slot);
        }
      } else {
        reapedPid = await this.destroySlot(slot);
      }

      // Clear slot references ONLY after destroySlot or warm retention succeeds so retries keep custody.
      record.slot = undefined;
      record.preclaimedSlot = undefined;
      record.preclaimedBootMode = undefined;
    } else if (record.unreapedCleanup) {
      reapedPid = await this.destroyUnreapedChrome(record.unreapedCleanup);
      record.unreapedCleanup = undefined;
    }

    if (!retainedAsWarm) {
      this.admission.releaseSlot(record.activeAdmissionId);
    }
    return reapedPid;
  }

  close(): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (this.#closePromise) return this.#closePromise;
    this.closing = true;
    this.refillDisabled = true;
    const run = this.performClose().then(
      () => {
        this.closed = true;
        if (this.#closePromise === run) {
          this.#closePromise = null;
        }
      },
      (error) => {
        if (this.#closePromise === run) {
          this.#closePromise = null;
        }
        throw error;
      },
    );
    this.#closePromise = run;
    return run;
  }

  private async performClose(): Promise<void> {
    this.shutdownAbortController.abort(new Error("LocalLeaseProvider closed"));
    if (this.sigintHandler) process.off("SIGINT", this.sigintHandler);
    if (this.sigtermHandler) process.off("SIGTERM", this.sigtermHandler);

    await Promise.allSettled([...this.inFlightWarmups]);

    const errors: unknown[] = [];
    const cleanupTasks = this.custody.endAll("pool_shutdown", errors);
    for (const slot of [...this.warmSlots]) {
      cleanupTasks.push(
        this.destroySlot(slot).then(
          () => {
            const idx = this.warmSlots.indexOf(slot);
            if (idx !== -1) this.warmSlots.splice(idx, 1);
            this.admission.releaseSlot(slot.admissionSlotId);
          },
          (err) => {
            errors.push(err);
          },
        ),
      );
    }
    for (const [principalId, slot] of [...this.principalReusableSlots.entries()]) {
      cleanupTasks.push(
        this.destroySlot(slot).then(
          () => {
            if (this.principalReusableSlots.get(principalId) === slot) {
              this.principalReusableSlots.delete(principalId);
            }
            this.admission.releaseSlot(slot.admissionSlotId);
          },
          (err) => {
            errors.push(err);
          },
        ),
      );
    }
    for (const cleanup of [...this.unreapedCleanups]) {
      cleanupTasks.push(
        this.destroyUnreapedChrome(cleanup).then(
          () => {},
          (err) => {
            errors.push(err);
          },
        ),
      );
    }

    await Promise.all(cleanupTasks);

    if (errors.length > 0) {
      throw new IncompleteCloseError("LocalLeaseProvider", errors);
    }
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }
}
