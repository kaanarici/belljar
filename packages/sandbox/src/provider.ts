// SPDX-License-Identifier: Apache-2.0
// Lends out Chrome in Firecracker machines, which stay apart even where a page breaks out of its browser.
import { rmSync } from "node:fs";
import { ExtensionValidationError, type HostAdmissionOptions, ignored } from "@belljar/contracts";
import type { LeaseSpec } from "@belljar/engine";
import { createSessionDir, LeaseProvider } from "@belljar/engine/internal";
import type { Frozen } from "./firecracker.ts";
import { GUEST_INIT_PROTOCOL } from "./guest.ts";
import { endLeftMachines, lockHost, run } from "./host.ts";
import { type SignedCohortManifest, verifyCohortManifest } from "./manifest.ts";
import { MicroVm, type MicroVmOptions, type VmKind } from "./microvm.ts";
import { type PrewarmedFile, prewarmSandboxAssets } from "./prewarm.ts";
import { Slots } from "./slots.ts";
import { assertEnforceable, clearLeftNetworks } from "./tap-network.ts";

/** With 512 MiB the guest's kernel kills Chrome. */
export const MIN_FIRECRACKER_MEM_SIZE_MIB = 768;

export interface FirecrackerLeaseProviderOptions extends MicroVmOptions {
  readonly manifest: SignedCohortManifest;
  readonly manifestPublicKeyPem: string;
  /** Compares the kernel and the disk with the manifest too, at first and whenever they change. */
  readonly verifyManifestFilesOnDisk?: boolean;
  /** Machines to have ready, unless they start cold (default: 2 for `warm_vm_pool`). */
  readonly warmVmPoolSize?: number;
  /** Reads the image into memory before the first machine needs it. */
  readonly prewarmPageCache?: boolean;
  readonly maxConcurrent?: number;
  /** Default: as many as the machine has memory for. With `false` only `maxConcurrent` counts. */
  readonly admission?: HostAdmissionOptions | false;
}

/** Any machine that waits can serve any lease, as the rest is said to the guest. */
const FOR_LEASE: VmKind = { key: "microvm" };
const TEMPLATE: VmKind = { isTemplate: true };

export class FirecrackerLeaseProvider extends LeaseProvider<VmKind, MicroVm> {
  readonly about: LeaseProvider<VmKind, MicroVm>["about"];
  readonly #dir: string;
  readonly #slots = new Slots();
  readonly #unlock?: () => void;
  /** Settles when nothing of an earlier daemon is in the way of new networks. */
  readonly #cleared?: Promise<void>;
  #base?: Promise<Frozen>;
  #prewarmed?: Promise<PrewarmedFile[]>;

  /** Throws unless the image is what was signed. */
  constructor(private readonly options: FirecrackerLeaseProviderOptions) {
    const {
      bootStrategy = "cold_vm",
      egressTransport,
      memSizeMib = 2_048,
      maxConcurrent,
      admission,
    } = options;
    const { warmVmPoolSize = bootStrategy === "warm_vm_pool" ? 2 : 0 } = options;
    super({
      maxConcurrent,
      warmPoolSize: bootStrategy === "cold_vm" ? 0 : warmVmPoolSize,
      admission: admission !== false && {
        // A machine may come to need all the memory it was given, and never gives any back.
        sessionMemoryMiB: memSizeMib,
        ...admission,
      },
    });
    if (memSizeMib < MIN_FIRECRACKER_MEM_SIZE_MIB)
      throw new RangeError(
        `memSizeMib must be at least ${MIN_FIRECRACKER_MEM_SIZE_MIB}, not ${memSizeMib}: Chrome does not run with less`,
      );
    if (bootStrategy === "base_snapshot" && egressTransport === "netns_tap")
      throw new RangeError(
        "Copies of one machine cannot have network cards: base_snapshot needs vsock_connect",
      );
    this.#verify();
    const { manifest, displayMode } = options;
    this.about = {
      engineDigest: manifest.payload.chromeDigest,
      isolation: "microvm_single_use",
      renderModes: [displayMode === "xvfb" ? "xvfb" : "headless-new"],
    };
    if (egressTransport === "netns_tap") this.#unlock = lockHost();
    endLeftMachines();
    if (this.#unlock)
      this.#cleared = clearLeftNetworks(options.host ?? { run }).catch(ignored("microvm: leftovers"));
    this.#dir = createSessionDir("vm");
  }

  #verify(): string {
    const {
      manifest,
      manifestPublicKeyPem,
      verifyManifestFilesOnDisk: areFilesChecked = false,
    } = this.options;
    const guestInitProtocol = GUEST_INIT_PROTOCOL;
    return verifyCohortManifest(manifest, manifestPublicKeyPem, { guestInitProtocol, areFilesChecked });
  }

  protected kindOf({ egressPolicy, stagedExtensionDirs = [] }: LeaseSpec): VmKind {
    // They are folders of the host, which no machine can read.
    if (stagedExtensionDirs.length)
      throw new ExtensionValidationError("extensions_unsupported_on_firecracker");
    const { egressTransport, netnsTap } = this.options;
    if (egressTransport === "netns_tap") assertEnforceable(egressPolicy, netnsTap);
    return FOR_LEASE;
  }
  protected start(...how: [VmKind, boolean, () => void, Promise<void>]): MicroVm {
    const blueprint = {
      options: this.options,
      image: this.options.manifest.payload,
      dir: this.#dir,
      slots: this.#slots,
      verify: () => this.#verify(),
      base: () => this.#frozen(),
      cleared: this.#cleared,
    };
    return new MicroVm(blueprint, ...how);
  }

  /** Made once, by the first who needs it. */
  #frozen(): Promise<Frozen> {
    this.#base ??= this.#freeze().catch((error) => {
      this.#base = undefined;
      throw error;
    });
    return this.#base;
  }
  async #freeze(): Promise<Frozen> {
    const template = this.launch(TEMPLATE, "starting", true);
    try {
      return await template.machine.freeze();
    } finally {
      await template.machine.destroy();
    }
  }

  /** Starting one takes most of what the host has, so a lease that has just begun gets a moment first. */
  protected override refillAfterMs(left: number): number {
    return left ? 500 : 100;
  }

  /** Reads the image into the host's memory. */
  prewarm(): Promise<PrewarmedFile[]> {
    const { kernelPath, rootfsPath } = this.options.manifest.payload;
    this.#prewarmed ??= prewarmSandboxAssets([kernelPath, rootfsPath]);
    return this.#prewarmed;
  }
  /** Has ready all that can be ready before anybody asks for a machine. */
  async warmup(count?: number): Promise<void> {
    if (this.options.prewarmPageCache) await this.prewarm();
    await this.fill(FOR_LEASE, count);
  }

  override async close(): Promise<void> {
    await super.close();
    this.#unlock?.();
    rmSync(this.#dir, { recursive: true, force: true });
  }
}
