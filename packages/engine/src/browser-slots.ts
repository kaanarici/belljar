// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import { debuglog } from "node:util";
import type * as Contracts from "@belljar/contracts";
import { HostAdmissionController, UnconfirmedProcessExitError } from "@belljar/contracts";
import type { EngineSlotConfig, EngineSlotInfo } from "@belljar/contracts/stealth";
import { type CdpSendOptions, createPipeTransport, QuietCdpClient } from "./cdp.ts";
import { type LaunchedChrome, launchChromeProcess, mergeSpkiPins } from "./chrome.ts";
import { type ChromeBinaryInfo, inspectChromeBinary } from "./chrome-binary.ts";
import { buildPersonaUserAgent } from "./chrome-identity-args.ts";
import { HostEgressBroker, type SecretVault } from "./egress.ts";
import { resolveEngineSlot, reverifyEngineBinaryDigest } from "./engine-slot.ts";
import { extractFullBrowserVersion } from "./identity.ts";
import { singleFlightTeardown } from "./lease-capacity.ts";
import { tracePipe } from "./pipe-trace.ts";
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
  /** Custom/patched Chromium slot: path, digest pin, routing label, extra switches, capabilities. */
  engineSlot?: EngineSlotConfig;
  controlTokenTtlMs?: number;
  slotStartupTimeoutMs?: number;
  admission?: HostAdmissionController | Contracts.HostAdmissionOptions;
  upstreamProxy?: Contracts.UpstreamProxyConfig;
  fallbackUpstreamProxies?: readonly Contracts.UpstreamProxyConfig[];
  /** Corporate CA bundle trusted by the broker's HTTPS proxy dials and, via SPKI pins, by Chrome. */
  caBundlePem?: string | readonly string[];
  secretVault?: SecretVault;
  onExfilAttempt?: (event: Contracts.ExfilAttemptEvent) => void;
  /**
   * Opt-in SIGINT/SIGTERM cleanup (default: `false`).
   * When enabled, closes active browsers on signal and re-raises the signal via `process.kill(process.pid, signal)`
   * so default process termination is never swallowed.
   */
  handleSignals?: boolean;
}

type WarmSlotSpawnOutcome = "admitted" | "refill_cap" | "ceiling";

type StartWarmSlotResult =
  | { readonly outcome: "started"; readonly task: Promise<WarmSlotSpawnOutcome> }
  | { readonly outcome: "refill_cap" }
  | { readonly outcome: "ceiling" };

export class BrowserSlots {
  binaryInfo: ChromeBinaryInfo;
  readonly engineSlotInfo: EngineSlotInfo;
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
  readonly caBundlePem?: string | readonly string[];
  readonly secretVault?: SecretVault;
  readonly onExfilAttempt?: (event: Contracts.ExfilAttemptEvent) => void;
  readonly shutdownAbortController = new AbortController();
  readonly principalReusableSlots = new Map<string, BrowserSlot>();
  readonly unreapedCleanups = new Set<OrphanedChromeCleanup>();
  readonly trackedPids = new Set<number>();
  private readonly expectedDigest?: string;
  private readonly inFlightByKey = new Map<string, number>();
  private readonly inFlightTasksByKey = new Map<string, Set<Promise<void>>>();

  refillDisabled = false;
  constructor(
    options: LocalLeaseProviderOptions,
    readonly warmSlots: BrowserSlot[],
    readonly inFlightWarmups: Set<Promise<void>>,
    private readonly isClosing: () => boolean,
  ) {
    const engine = resolveEngineSlot(options);
    this.binaryInfo = engine.binaryInfo;
    this.engineSlotInfo = engine.engineSlotInfo;
    this.extraChromeArgs = engine.extraChromeArgs;
    this.expectedDigest = options.engineSlot?.expectedDigest;
    this.warmPoolSize = Math.max(0, options.warmPoolSize ?? 2);
    this.maxConcurrent = Math.max(1, options.maxConcurrent ?? 8);
    this.defaultRenderProfile = options.defaultRenderProfile ?? {
      mode: "headless-new",
      viewport: { width: 1280, height: 720 },
      locale: "en-US",
    };
    this.caBundlePem = options.caBundlePem;
    this.defaultSpkiPins = mergeSpkiPins(options.defaultSpkiPins, options.caBundlePem);
    this.graphicsMode = options.graphicsMode;
    this.displayMode = options.displayMode;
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

  renderKeyFor(profile: Contracts.RenderProfile, spkiPins?: readonly string[]): string {
    return makeRenderKey(profile, spkiPins, this.graphicsMode, this.displayMode, this.extraChromeArgs);
  }

  private warmCountForKey(key: string): number {
    return this.warmSlots.filter((slot) => slot.renderKey === key).length;
  }

  private warmAndInFlightForKey(key: string): number {
    return this.warmCountForKey(key) + (this.inFlightByKey.get(key) ?? 0);
  }

  private startWarmSlot(
    profile: Contracts.RenderProfile,
    spkiPins: readonly string[],
    key: string,
    logMessage: string,
  ): StartWarmSlotResult {
    if (this.isClosing() || this.refillDisabled) return { outcome: "ceiling" };
    const adm = this.admission.tryAdmitWarmRefill();
    if (!adm.admitted || !adm.slotId) {
      return { outcome: adm.reason === "refill_cap_reached" ? "refill_cap" : "ceiling" };
    }
    this.inFlightByKey.set(key, (this.inFlightByKey.get(key) ?? 0) + 1);
    const task = this.spawnWarmSlot(profile, spkiPins, key, adm.slotId);
    let tracked!: Promise<void>;
    tracked = task
      .then(
        () => undefined,
        () => {
          // Explicit caller observes rejection via `task`; close() only waits for settlement.
          debuglog("belljar")(logMessage);
        },
      )
      .finally(() => {
        this.inFlightWarmups.delete(tracked);
        const keyTasks = this.inFlightTasksByKey.get(key);
        keyTasks?.delete(tracked);
        if (keyTasks?.size === 0) this.inFlightTasksByKey.delete(key);
      });
    this.inFlightWarmups.add(tracked);
    const keyTasks = this.inFlightTasksByKey.get(key) ?? new Set<Promise<void>>();
    keyTasks.add(tracked);
    this.inFlightTasksByKey.set(key, keyTasks);
    return { outcome: "started", task };
  }

  async warmup(
    profile: Contracts.RenderProfile = this.defaultRenderProfile,
    count = this.warmPoolSize,
    spkiPins: readonly string[] = this.defaultSpkiPins,
  ): Promise<void> {
    if (this.isClosing() || this.refillDisabled || count <= 0) return;
    const key = this.renderKeyFor(profile, spkiPins);
    const needed = Math.max(0, count - this.warmAndInFlightForKey(key));
    let firstError: unknown;
    let hasError = false;

    if (needed > 0) {
      const lanes = Math.max(1, Math.min(needed, this.admission.maxConcurrentRefills || 1));
      const runLane = async (): Promise<void> => {
        while (
          !hasError &&
          !this.isClosing() &&
          !this.refillDisabled &&
          this.warmAndInFlightForKey(key) < count
        ) {
          const started = this.startWarmSlot(profile, spkiPins, key, "browser-slots: Warmup failed");
          if (started.outcome === "ceiling") break;
          if (started.outcome === "refill_cap") {
            if (this.inFlightWarmups.size === 0) break;
            await Promise.race([...this.inFlightWarmups]);
            continue;
          }
          try {
            if ((await started.task) === "ceiling") break;
          } catch (error) {
            if (!hasError) {
              hasError = true;
              firstError = error;
            }
            break;
          }
        }
      };
      await Promise.all(Array.from({ length: lanes }, () => runLane()));
    }
    if (hasError) throw firstError;

    while (!this.isClosing() && !this.refillDisabled && this.warmCountForKey(key) < count) {
      const pending = this.inFlightTasksByKey.get(key);
      if (!pending || pending.size === 0) break;
      await Promise.allSettled([...pending]);
    }
  }

  scheduleReplenish(
    profile: Contracts.RenderProfile,
    spkiPins: readonly string[] = this.defaultSpkiPins,
  ): void {
    if (this.isClosing() || this.refillDisabled || this.warmPoolSize <= 0) return;
    const key = this.renderKeyFor(profile, spkiPins);
    const deficit = this.warmPoolSize - this.warmAndInFlightForKey(key);
    if (deficit <= 0) return;
    const availableRefillSlots = Math.max(
      0,
      this.admission.maxConcurrentRefills - this.admission.getAdmissionSnapshot().slots.inFlight,
    );
    const toSchedule = Math.min(deficit, availableRefillSlots);
    for (let i = 0; i < toSchedule; i++) {
      if (
        this.startWarmSlot(profile, spkiPins, key, "browser-slots: Slot warmup failed").outcome !== "started"
      ) {
        break;
      }
    }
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
    spkiPins: readonly string[],
    key: string,
    admissionSlotId: string,
  ): Promise<WarmSlotSpawnOutcome> {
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
        return "ceiling";
      }
      this.admission.markWarmReady(admissionSlotId);
      this.warmSlots.push(slot);
      return "admitted";
    } catch (error) {
      if (!retainedOrphan) {
        this.admission.releaseSlot(admissionSlotId);
      }
      throw error;
    } finally {
      const remaining = (this.inFlightByKey.get(key) ?? 0) - 1;
      if (remaining <= 0) this.inFlightByKey.delete(key);
      else this.inFlightByKey.set(key, remaining);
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
      enableExtensions?: boolean;
      onUnreaped?: (cleanup: OrphanedChromeCleanup) => void;
    } = {},
  ): Promise<BrowserSlot> {
    const startupDeadline = options.deadlineMs ?? Date.now() + this.slotStartupTimeoutMs;
    const nextSendOptions = (): CdpSendOptions => ({
      timeoutMs: Math.max(0, startupDeadline - Date.now()),
      ...(options.signal ? { signal: options.signal } : {}),
    });

    const abortErr = () =>
      options.signal?.reason instanceof Error ? options.signal.reason : new Error("Slot creation aborted");
    if (options.signal?.aborted) throw abortErr();
    if (startupDeadline <= Date.now()) throw new Error("Slot creation deadline already expired");

    const broker = await HostEgressBroker.start({
      ...(this.upstreamProxy ? { upstreamProxy: this.upstreamProxy } : {}),
      ...(this.fallbackUpstreamProxies ? { fallbackUpstreamProxies: this.fallbackUpstreamProxies } : {}),
      ...(this.caBundlePem ? { caBundlePem: this.caBundlePem } : {}),
      ...(this.secretVault ? { secretVault: this.secretVault } : {}),
      ...(this.onExfilAttempt ? { onExfilAttempt: this.onExfilAttempt } : {}),
    });
    if (options.signal?.aborted || startupDeadline <= Date.now()) {
      await broker.close();
      throw options.signal?.aborted ? abortErr() : new Error("Slot creation deadline expired");
    }

    // Broker starts with NO binding (DENY ALL) so Chrome makes zero external calls while warm.
    const spkiPins = options.spkiPins && options.spkiPins.length > 0 ? [...options.spkiPins] : undefined;
    let chrome: LaunchedChrome;
    try {
      reverifyEngineBinaryDigest(this.binaryInfo.executablePath, this.expectedDigest);
      // Chrome updates itself under a running daemon; the user agent below must name the new version.
      this.binaryInfo = inspectChromeBinary(this.binaryInfo.executablePath);
      chrome = launchChromeProcess({
        executablePath: this.binaryInfo.executablePath,
        renderProfile: profile,
        proxyPort: broker.port,
        userAgent: buildPersonaUserAgent(this.binaryInfo.major, profile),
        ...(this.graphicsMode ? { graphicsMode: this.graphicsMode } : {}),
        ...(this.displayMode ? { displayMode: this.displayMode } : {}),
        ...(spkiPins ? { spkiPins } : {}),
        ...(this.caBundlePem ? { caBundlePem: this.caBundlePem } : {}),
        ...(this.extraChromeArgs.length > 0 ? { extraArgs: [...this.extraChromeArgs] } : {}),
        ...(options.enableExtensions ? { enableExtensions: true } : {}),
      });
    } catch (error) {
      await broker.close();
      throw error;
    }
    this.trackedPids.add(chrome.pid);
    void chrome.exited.then(() => this.trackedPids.delete(chrome.pid));

    const transport = tracePipe(createPipeTransport(chrome.writePipe, chrome.readPipe));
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
        renderKey: this.renderKeyFor(profile, spkiPins),
        admissionSlotId: options.admissionSlotId ?? slotId,
        initialSessionId: attached.sessionId,
        initialTargetId: pageTarget.targetId,
        initialMainFrameId: frameTree.frameTree.frame.id,
        ownerPrincipalId: null,
        reusable: false,
      };
    } catch (error) {
      const stderrTail = chrome.stderrTail();
      const baseMsg = error instanceof Error ? error.message : String(error);
      const enrichedError =
        stderrTail && !baseMsg.includes(stderrTail)
          ? new Error(`${baseMsg}; chrome stderr: ${stderrTail.slice(-600)}`, { cause: error })
          : error;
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
            enrichedError instanceof Error ? enrichedError.message : String(enrichedError)
          }`,
        );
      }
      await broker.close();
      this.trackedPids.delete(chrome.pid);
      throw enrichedError;
    }
  }

  private async teardownResources(target: {
    chrome: LaunchedChrome;
    cdp?: QuietCdpClient;
    broker: HostEgressBroker;
  }): Promise<number> {
    target.broker.revoke();
    target.cdp?.close();
    const pid = target.chrome.pid;
    const reapRes = await target.chrome.killAndReap();
    if (reapRes && reapRes.exited === false) throw new UnconfirmedProcessExitError("chrome", pid);
    await target.broker.close();
    this.trackedPids.delete(pid);
    return pid;
  }

  destroyUnreapedChrome(entry: OrphanedChromeCleanup): Promise<number> {
    return singleFlightTeardown(entry, async () => {
      const pid = await this.teardownResources(entry);
      if (entry.admissionSlotId) this.admission.releaseSlot(entry.admissionSlotId);
      this.unreapedCleanups.delete(entry);
      return pid;
    });
  }

  destroySlot(slot: BrowserSlot): Promise<number> {
    return singleFlightTeardown(slot, () => this.teardownResources(slot));
  }

  // Admission must succeed before removing a slot from either pool. Callers
  // select and claim synchronously so that the warm index stays valid.
  availableSlot(spec: Contracts.SessionSpec, renderKey: string) {
    if (spec.stagedExtensionDirs?.length) return; // Extension leases always get a fresh, never-reused process.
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
