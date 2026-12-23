// SPDX-License-Identifier: Apache-2.0
// Lends out Chrome processes on this host.
import type * as Contracts from "@belljar/contracts";
import {
  ExtensionValidationError,
  MAX_EXTENSIONS_PER_LEASE,
  MAX_SECRETS_PER_LEASE,
} from "@belljar/contracts";
import { assertSafeChromeExtraArgs } from "./chrome-args-policy.ts";
import { type ChromeBinaryInfo, inspectChromeBinary } from "./chrome-binary.ts";
import { mergeSpkiPins } from "./chrome-ca.ts";
import { type ChromeKind, ChromeMachine, type ChromeMachineOptions } from "./chrome-machine.ts";
import { SecretVault } from "./egress.ts";
import { detectHostTimeZone } from "./identity.ts";
import type { LeaseSpec } from "./lease.ts";
import { LeaseProvider } from "./lease-provider.ts";

export interface LocalLeaseProviderOptions extends ChromeMachineOptions {
  /**
   * Browsers of each kind to have ready, once one was asked for. With `demand` (default) it is one or two, only while
   * sessions keep coming and only where `admission` has room to spare. A script with one session starts one browser.
   */
  warmPoolSize?: number | "demand";
  /** At most so many sessions at once (default: as many as the machine has room for). */
  maxConcurrent?: number;
  defaultRenderProfile?: Contracts.RenderProfile;
  defaultSpkiPins?: readonly string[];
  /**
   * How the machine decides how many there can be, by its free memory and how busy its processors are. With `false`
   * only `maxConcurrent` counts (then 8 unless you say). That is also the default where nobody can
   * tell, such as on a Mac under Node.
   */
  admission?: Contracts.HostAdmissionOptions | false;
  secretVault?: SecretVault;
}

/** Whoever opens eight sessions at once in a program of their own gets them where they fit. */
const OWN_PROGRAM: Contracts.HostAdmissionOptions = { lightSessions: 8 };
const canMeasure =
  process.platform === "linux" || (process.platform === "darwin" && process.versions.bun !== undefined);

const DEFAULT_PROFILE: Contracts.RenderProfile = {
  mode: "headless-new",
  viewport: { width: 1280, height: 720 },
  locale: "en-US",
};

export class LocalLeaseProvider extends LeaseProvider<ChromeKind, ChromeMachine> {
  protected override readonly onExfilAttempt?: LocalLeaseProviderOptions["onExfilAttempt"];

  constructor(private readonly options: LocalLeaseProviderOptions = {}) {
    const { warmPoolSize = "demand", maxConcurrent, admission = canMeasure && OWN_PROGRAM } = options;
    super({ admission, maxConcurrent, warmPoolSize });
    assertSafeChromeExtraArgs(options.extraChromeArgs ?? []);
    inspectChromeBinary(options.executablePath);
    this.onExfilAttempt = options.onExfilAttempt;
  }

  /** Chrome updates itself, so this is what the next browser will be. */
  get engineInfo(): ChromeBinaryInfo {
    return inspectChromeBinary(this.options.executablePath);
  }
  get about(): Pick<Contracts.CapacityV1, "engineDigest" | "isolation" | "renderModes"> {
    const { displayMode = "" } = this.options;
    const renderModes = (["headless-new", "headed", "xvfb"] as const).filter((mode) =>
      mode.startsWith(displayMode),
    );
    return { engineDigest: this.engineInfo.digest, isolation: "process_single_use", renderModes };
  }

  get liveTrackedPids(): number[] {
    return this.machines.flatMap(({ pid }) => pid ?? []);
  }

  protected override newVault = () => new SecretVault(this.options.secretVault, MAX_SECRETS_PER_LEASE);

  #kind(profile: Contracts.RenderProfile, spkiPins = this.options.defaultSpkiPins): ChromeKind {
    const pins = mergeSpkiPins(spkiPins, this.options.caBundlePem);
    const {
      timeZone = detectHostTimeZone(),
      locale = "en-US",
      viewport = DEFAULT_PROFILE.viewport,
    } = profile;
    const {
      mode,
      acceptLanguage,
      screen,
      windowPosition,
      mobile = false,
      platform,
      enablePdfViewer = true,
    } = profile;
    // All of it goes into the switches or the profile folder, so it cannot be changed later.
    const looks = [
      timeZone,
      locale,
      viewport,
      mode,
      acceptLanguage,
      screen,
      windowPosition,
      mobile,
      enablePdfViewer,
    ];
    const key = JSON.stringify([...looks, platform?.os, platform?.userAgentTemplate, pins]);
    return { key, profile, spkiPins: pins, hasExtensions: false };
  }
  protected kindOf({ renderProfile, egressPolicy, stagedExtensionDirs = [] }: LeaseSpec): ChromeKind {
    if (stagedExtensionDirs.length > MAX_EXTENSIONS_PER_LEASE)
      throw new ExtensionValidationError("too_many_extensions");
    const kind = this.#kind(renderProfile, egressPolicy.spkiPins);
    return stagedExtensionDirs.length ? { ...kind, key: undefined, hasExtensions: true } : kind;
  }
  protected start(...how: [ChromeKind, boolean, () => void, Promise<void>]): ChromeMachine {
    return new ChromeMachine(this.options, ...how);
  }

  /** Has browsers ready before anybody asks for one. Who says how many has them replaced from then on. */
  warmup(profile = this.options.defaultRenderProfile ?? DEFAULT_PROFILE, count?: number): Promise<void> {
    if (count !== undefined && typeof this.options.warmPoolSize !== "number") this.keepReady(count);
    return this.fill(this.#kind(profile), count);
  }
}
