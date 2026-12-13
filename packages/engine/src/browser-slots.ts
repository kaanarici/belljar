// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import { debuglog } from "node:util";
import type * as Contracts from "@belljar/contracts";
import { HostAdmissionController, UnconfirmedProcessExitError } from "@belljar/contracts";
import { type CdpSendOptions, createPipeTransport, QuietCdpClient } from "./cdp.ts";
import { assertSafeChromeExtraArgs, type LaunchedChrome, launchChromeProcess } from "./chrome.ts";
import { buildPersonaUserAgent, type ChromeBinaryInfo, inspectChromeBinary } from "./chrome-binary.ts";
import { HostEgressBroker, type SecretVault } from "./egress.ts";
import { extractFullBrowserVersion } from "./identity.ts";
import { singleFlightTeardown } from "./lease-capacity.ts";
import { initializePage, makeRenderKey } from "./slot-setup.ts";

export interface BrowserSlot {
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

export interface OrphanedChromeCleanup {
  readonly id: string;
  readonly chrome: LaunchedChrome;
  readonly cdp?: QuietCdpClient;
  readonly broker: HostEgressBroker;
  readonly admissionSlotId?: string;
  destroyPromise?: Promise<number>;
}

export interface LocalLeaseProviderOptions {
  executablePath?: string;
  warmPoolSize?: number;
  maxConcurrent?: number;
  defaultRenderProfile?: Contracts.RenderProfile;
  defaultSpkiPins?: string[];
  graphicsMode?: Contracts.ChromeGraphicsMode;
  displayMode?: Contracts.ChromeDisplayMode;
  /** Optional non-reserved Chrome switches (validated by `assertSafeChromeExtraArgs`), e.g. for patched binaries. */
  extraChromeArgs?: readonly string[];
  controlTokenTtlMs?: number;
  slotStartupTimeoutMs?: number;
  admission?: HostAdmissionController | Contracts.HostAdmissionOptions;
  upstreamProxy?: Contracts.UpstreamProxyConfig;
  fallbackUpstreamProxies?: readonly Contracts.UpstreamProxyConfig[];
  secretVault?: SecretVault;
  onExfilAttempt?: (event: Contracts.ExfilAttemptEvent) => void;
  /**
   * Opt-in SIGINT/SIGTERM cleanup (default: `false`).
   * When enabled, closes active browsers on signal and re-raises the signal via `process.kill(process.pid, signal)`
   * so default process termination is never swallowed.
   */
  handleSignals?: boolean;
}

export class BrowserSlots {
  readonly binaryInfo: ChromeBinaryInfo;
  readonly warmPoolSize: number;
  readonly maxConcurrent: number;
  readonly defaultRenderProfile: Contracts.RenderProfile;
  readonly defaultSpkiPins: readonly string[];
  readonly graphicsMode?: Contracts.ChromeGraphicsMode;
  readonly displayMode?: Contracts.ChromeDisplayMode;
  readonly extraChromeArgs: readonly string[];
  readonly slotStartupTimeoutMs: number;
  readonly admission: HostAdmissionController;
  readonly upstreamProxy?: Contracts.UpstreamProxyConfig;
  readonly fallbackUpstreamProxies?: readonly Contracts.UpstreamProxyConfig[];
  readonly secretVault?: SecretVault;
  readonly onExfilAttempt?: (event: Contracts.ExfilAttemptEvent) => void;
  readonly shutdownAbortController = new AbortController();
  readonly principalReusableSlots = new Map<string, BrowserSlot>();
  readonly unreapedCleanups = new Set<OrphanedChromeCleanup>();
  readonly trackedPids = new Set<number>();

  refillDisabled = false;
  constructor(
    options: LocalLeaseProviderOptions,
    readonly warmSlots: BrowserSlot[],
    readonly inFlightWarmups: Set<Promise<void>>,
    private readonly isClosing: () => boolean,
  ) {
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
  }

  async warmup(
    profile: Contracts.RenderProfile = this.defaultRenderProfile,
    count = this.warmPoolSize,
    spkiPins: readonly string[] = this.defaultSpkiPins,
  ): Promise<void> {
    if (this.isClosing() || this.refillDisabled || count <= 0) return;
    const key = makeRenderKey(profile, spkiPins, this.graphicsMode, this.displayMode, this.extraChromeArgs);
    const existing = this.warmSlots.filter((s) => s.renderKey === key).length;
    const needed = Math.max(0, count - existing);
    const tasks: Promise<void>[] = [];
    for (let i = 0; i < needed; i++) {
      const task = this.spawnWarmSlot(profile, spkiPins);
      const tracked = task.catch(() => {
        // Explicit caller observes rejection via `task`; close() only waits for settlement.

        debuglog("belljar")("browser-slots: Warmup failed");
      });
      this.inFlightWarmups.add(tracked);
      void tracked.finally(() => this.inFlightWarmups.delete(tracked));
      tasks.push(task);
    }
    await Promise.all(tasks);
  }

  scheduleReplenish(
    profile: Contracts.RenderProfile,
    spkiPins: readonly string[] = this.defaultSpkiPins,
  ): void {
    if (this.isClosing() || this.refillDisabled || this.warmPoolSize <= 0) return;
    const key = makeRenderKey(profile, spkiPins, this.graphicsMode, this.displayMode, this.extraChromeArgs);
    const existing = this.warmSlots.filter((s) => s.renderKey === key).length;
    if (existing + this.inFlightWarmups.size >= this.warmPoolSize) return;
    const task = this.spawnWarmSlot(profile, spkiPins).catch(() => {
      // ignore background warmup failure on shutdown

      debuglog("belljar")("browser-slots: Slot warmup failed");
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
    profile: Contracts.RenderProfile,
    spkiPins: readonly string[] = this.defaultSpkiPins,
  ): Promise<void> {
    if (this.isClosing() || this.refillDisabled) return;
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
      if (this.isClosing()) {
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

  async createSlot(
    profile: Contracts.RenderProfile,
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
      const { version, attached, pageTarget, frameTree } = await initializePage(cdp, nextSendOptions);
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

  destroyUnreapedChrome(entry: OrphanedChromeCleanup): Promise<number> {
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

  destroySlot(slot: BrowserSlot): Promise<number> {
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

  // Admission must succeed before removing a slot from either pool. Callers
  // select and claim synchronously so that the warm index stays valid.
  availableSlot(spec: Contracts.SessionSpec, renderKey: string) {
    const matches = (slot: BrowserSlot) => slot.renderKey === renderKey && !slot.cdp.isClosed;
    const principal = spec.principalId;
    const reusable = spec.reusePrincipalSlot && this.principalReusableSlots.get(principal);
    if (reusable && matches(reusable)) {
      return {
        slot: reusable,
        bootMode: "same_principal_reuse" as const,
        claim: () => this.principalReusableSlots.delete(principal),
      };
    }
    const index = this.warmSlots.findIndex(matches);
    const slot = this.warmSlots[index];
    if (slot) {
      return { slot, bootMode: "warm_pool" as const, claim: () => this.warmSlots.splice(index, 1) };
    }
  }
}
