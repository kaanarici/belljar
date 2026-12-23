// SPDX-License-Identifier: Apache-2.0
// One Firecracker machine for one lease, with a Chrome inside and a way out of its own, which is shut until then.
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  type ChromeDisplayMode,
  type ChromeGraphicsMode,
  type EgressPolicy,
  ignored,
  type RenderProfile,
  takeTurn,
  UnconfirmedProcessExitError,
  type UpstreamProxyConfig,
} from "@belljar/contracts";
import {
  applyIdentity,
  type BrowserLease,
  buildCoherentIdentity,
  buildPersonaUserAgent,
  buildScreenInfoArg,
  HostEgressBroker,
  QuietCdpClient,
} from "@belljar/engine";
import { type Bound, buildAcceptLanguages, type Kind, type Machine } from "@belljar/engine/internal";
import { FirecrackerApi, type Frozen, vmmCommand } from "./firecracker.ts";
import { EgressBridge, Guest, type GuestLaunch } from "./guest.ts";
import { type Running, run, start } from "./host.ts";
import { type CohortManifestPayload, ManifestVerificationError } from "./manifest.ts";
import type { Slots } from "./slots.ts";
import { type Host, type NetnsTapConfig, TapNetwork } from "./tap-network.ts";
import { MTU } from "./tunnel.ts";

/** Names in a machine's folder. The whole path of a socket has to fit into about 100 characters. */
const API_SOCKET = "api";
const VSOCK = "v";
const BOOT_LIMIT_MS = 30_000;
const PREWARM_LIMIT_MS = 15_000;
const KERNEL_ARGS = "console=ttyS0 reboot=k panic=1 root=/dev/vda ro init=/init pci=off loglevel=5";
/** The guest's own screen. Naming it would have the guest drop the Chrome that waits. */
const GUEST_SCREEN = "{1440x900 workAreaLeft=0 workAreaTop=25 workAreaRight=0 workAreaBottom=0}";

export interface VmmRequest {
  readonly id: string;
  readonly apiSocketPath: string;
  /** Firecracker has to run here, as the path of the socket it is given, and keeps in snapshots, is relative. */
  readonly workDir: string;
  /** The network namespace to run in. */
  readonly netns?: string;
}

export interface MicroVmOptions {
  /** How they start: when asked for (default), ahead of demand, or as copies of one frozen before its Chrome. */
  readonly bootStrategy?: "cold_vm" | "warm_vm_pool" | "base_snapshot";
  readonly firecrackerBinaryPath?: string;
  /** Default: 2. */
  readonly vcpuCount?: number;
  /** Default: 2048. */
  readonly memSizeMib?: number;
  /** Has machines that wait start their Chrome, too. */
  readonly warmChrome?: boolean;
  /** Through the host (default), or with a network card of their own, for HTTP/3. */
  readonly egressTransport?: "vsock_connect" | "netns_tap";
  readonly netnsTap?: NetnsTapConfig;
  readonly graphicsMode?: ChromeGraphicsMode;
  readonly displayMode?: ChromeDisplayMode;
  readonly upstreamProxy?: UpstreamProxyConfig;
  /** Stands in for Firecracker, and for what `ip` and `nft` do on the host. */
  readonly spawnVmm?: (request: VmmRequest) => Running | Promise<Running>;
  readonly host?: Host;
}

/** What all machines of a provider have in common. */
export interface Blueprint {
  readonly options: MicroVmOptions;
  readonly image: CohortManifestPayload;
  /** A private folder, in which each machine has its own. */
  readonly dir: string;
  readonly slots: Slots;
  /** Throws unless the image still is what was signed, and returns the digest of its manifest. */
  verify(): string;
  /** The frozen machine that others are copies of. */
  base(): Promise<Frozen>;
  /** Settles when the host has nothing left of an earlier daemon's networks. */
  readonly cleared?: Promise<void>;
}

export interface VmKind extends Kind {
  /** It is there to be frozen. */
  readonly isTemplate?: boolean;
}

/** The way to the network: shut at first, opened for a lease, and once it is shut again, shut for good. */
interface WayOut {
  open(policy: EgressPolicy): void | Promise<void>;
  shut(): void | Promise<void>;
  /** Throws while something of it is left on the host. Then it can be called again. */
  close(): Promise<void>;
}

interface Up {
  readonly guest: Guest;
  readonly api: FirecrackerApi;
  readonly imageDigest: string;
}

const userAgentFor = (chromeVersion = "", profile?: RenderProfile) =>
  buildPersonaUserAgent(Number.parseInt(chromeVersion, 10) || 140, profile, "linux");

/** What the guest starts its Chrome with, where a lease wants something else than the guest does by itself. */
function launchFor(profile: RenderProfile, chromeVersion?: string): GuestLaunch {
  const { viewport = { width: 1280, height: 720 }, windowPosition, locale, timeZone } = profile;
  const pair = (one: number, two: number) =>
    [one, two].map((value) => Math.max(0, Math.round(value))).join(",");
  const size = pair(viewport.width, viewport.height);
  const screen = buildScreenInfoArg(profile).replace("--screen-info=", "");
  return {
    userAgent: chromeVersion && userAgentFor(chromeVersion, profile),
    chromeScreenInfo: screen === GUEST_SCREEN ? undefined : screen,
    chromeWindowSize: size === "1280,720" ? undefined : size,
    chromeWindowPosition: windowPosition && pair(windowPosition.x, windowPosition.y),
    chromeLocale: locale?.toLowerCase() === "en-us" ? undefined : locale,
    chromeAcceptLanguages: buildAcceptLanguages(profile),
    chromeTimeZone: timeZone,
    disablePdfViewer: profile.enablePdfViewer === false ? true : undefined,
  };
}

export class MicroVm implements Machine {
  readonly isolation = "microvm_single_use";
  readonly up: Promise<Up>;
  readonly #id = randomUUID().slice(0, 8);
  readonly #dir: string;
  readonly #isCopy: boolean;
  #broker?: HostEgressBroker;
  #network?: TapNetwork;
  #wayOut?: WayOut;
  #vmm?: Running;
  #guest?: Guest;
  readonly #calledOff = new AbortController();
  #ending?: Promise<number | undefined>;

  constructor(
    private readonly blueprint: Blueprint,
    private readonly kind: VmKind,
    readonly isWarm: boolean,
    private readonly onGone: () => void,
    private readonly turn: Promise<void>,
  ) {
    this.#dir = join(blueprint.dir, this.#id);
    this.#isCopy = blueprint.options.bootStrategy === "base_snapshot" && !kind.isTemplate;
    this.up = this.#start();
    this.up.catch(ignored("microvm: start"));
  }

  get isAlive(): boolean {
    return this.#vmm?.isAlive() === true && this.#guest?.isClosed === false;
  }
  get pid(): number | undefined {
    return this.#vmm?.pid;
  }

  async #start(): Promise<Up> {
    const { options, image, slots } = this.blueprint;
    const { firecrackerBinaryPath = "firecracker", upstreamProxy, host = { run, start } } = options;
    await takeTurn(this.turn, this.#calledOff.signal);
    const imageDigest = this.blueprint.verify();
    const base = this.#isCopy ? await this.blueprint.base() : undefined;
    const broker = await HostEgressBroker.start({ upstreamProxy });
    this.#broker = broker;
    mkdirSync(this.#dir, { mode: 0o700 });
    const vsockPath = join(this.#dir, VSOCK);
    if (options.egressTransport === "netns_tap") {
      await this.blueprint.cleared;
      this.#network = new TapNetwork(slots, options.netnsTap ?? {}, host, this.#dir);
      this.#wayOut = this.#network;
      await this.#network.start();
    } else this.#wayOut = await EgressBridge.start(vsockPath, broker.port);

    const request = {
      id: this.#id,
      apiSocketPath: join(this.#dir, API_SOCKET),
      workDir: this.#dir,
      netns: this.#network?.slot.netns,
    };
    const spawn =
      options.spawnVmm ?? (() => start(vmmCommand(firecrackerBinaryPath, request), request.workDir));
    const vmm = await spawn(request);
    this.#vmm = vmm;
    const deadline = Date.now() + BOOT_LIMIT_MS;
    const isWanted = () => !this.#calledOff.signal.aborted && vmm.isAlive() && Date.now() < deadline;
    const api = new FirecrackerApi(request.apiSocketPath);
    await api.listens(isWanted);
    const version = await api.version();
    if (version !== image.firecrackerVersion && `v${version}` !== image.firecrackerVersion)
      throw new ManifestVerificationError([
        `the image is for Firecracker ${image.firecrackerVersion}, and this is ${version}`,
      ]);
    if (base) await api.thaw(base);
    else await this.#boot(api);
    const guest = await Guest.reach(vsockPath, this.#network ? 1 : 0, isWanted);
    this.#guest = guest;
    if (base && this.isWarm && guest.ready?.prewarmCapable)
      await guest.prewarm(userAgentFor(image.chromeVersion), PREWARM_LIMIT_MS);
    return { guest, api, imageDigest };
  }

  #boot(api: FirecrackerApi): Promise<void> {
    const { options, image } = this.blueprint;
    const {
      vcpuCount = 2,
      memSizeMib = 2_048,
      warmChrome,
      bootStrategy,
      graphicsMode,
      displayMode,
    } = options;
    const { slot } = this.#network ?? {};
    const switches = {
      BELLJAR_WARM_CHROME: warmChrome && this.isWarm && bootStrategy === "warm_vm_pool",
      BELLJAR_GPU_LAVAPIPE: graphicsMode === "lavapipe",
      BELLJAR_XVFB: displayMode === "xvfb",
      "belljar.snapshot_capable": this.kind.isTemplate,
      "belljar.netns_tap": slot,
    };
    const on = Object.entries(switches).flatMap(([name, isOn]) => (isOn ? `${name}=1` : []));
    if (slot)
      on.push(`belljar.guest_ip=${slot.guestIp}`, `belljar.gw_ip=${slot.gatewayIp}`, `belljar.mtu=${MTU}`);
    return api.boot({
      cores: vcpuCount,
      memoryMiB: memSizeMib,
      kernelPath: image.kernelPath,
      kernelArgs: [KERNEL_ARGS, ...on].join(" "),
      rootfsPath: image.rootfsPath,
      vsockPath: VSOCK,
      card: slot,
    });
  }

  async bind({ leaseId, generation, spec }: BrowserLease): Promise<Bound> {
    const { renderProfile, egressPolicy, upstreamProxy, deadlineMs } = spec;
    const { chromeDigest, chromeVersion } = this.blueprint.image;
    const { guest, imageDigest } = await this.up;
    const broker = this.#broker as HostEgressBroker;
    broker.bind(leaseId, generation, egressPolicy, upstreamProxy);
    await this.#wayOut?.open(egressPolicy);
    const askedAt = Date.now();
    const { engineVersion, engineDigest, preattachedSessionId } = await guest.bind(
      { leaseId, generation, imageDigest, engineDigest: chromeDigest, nicCount: this.#network ? 1 : 0 },
      launchFor(renderProfile, chromeVersion),
      { mustReseed: this.#isCopy, timeoutMs: deadlineMs - askedAt },
    );
    const cdp = new QuietCdpClient(guest.transport);
    const rebindMs = Date.now() - askedAt;
    const guestPlatform = { platform: "Linux", platformVersion: "", architecture: "x86" } as const;
    const userAgent = userAgentFor(engineVersion, renderProfile);
    const identity = buildCoherentIdentity(engineVersion, userAgent, renderProfile, guestPlatform);
    const introduce = async (sessionId: string) => {
      await applyIdentity(cdp, { sessionId, type: "page" }, identity, renderProfile);
      return sessionId;
    };
    const newTab = async () => {
      const blank = { url: "about:blank" };
      const { targetId } = await cdp.send<{ targetId: string }>("Target.createTarget", blank);
      const attach = { targetId, flatten: true };
      return introduce((await cdp.send<{ sessionId: string }>("Target.attachToTarget", attach)).sessionId);
    };
    // The tab the guest prepared may be broken.
    const sessionId = await (preattachedSessionId ? introduce(preattachedSessionId).catch(newTab) : newTab());
    return { cdp, broker, sessionId, identity, engineVersion, engineDigest, rebindMs };
  }

  /** Freezes it for good before it has started a Chrome, so that others can go on from there. */
  async freeze(): Promise<Frozen> {
    const { guest, api } = await this.up;
    if (guest.ready?.chromePrewarmed) throw new Error("The machine to copy has started a Chrome already");
    // Now it waits for a connection, as every copy of it will.
    guest.transport.close();
    const dir = join(this.blueprint.dir, `base-${this.#id}`);
    mkdirSync(dir, { mode: 0o700 });
    const files = { statePath: join(dir, "state"), memoryPath: join(dir, "memory") };
    await api.freeze(files);
    return files;
  }

  async cut(): Promise<void> {
    const shut = this.#wayOut?.shut();
    this.#broker?.revoke();
    this.#guest?.transport.close();
    await shut;
  }

  destroy(): Promise<number | undefined> {
    this.#ending ??= this.#end().catch((error) => {
      this.#ending = undefined;
      throw error;
    });
    return this.#ending;
  }
  async #end(): Promise<number | undefined> {
    this.#calledOff.abort(new Error("the machine is being taken down"));
    // Whatever could not be shut has nobody left to use it soon.
    await this.cut().catch(ignored("microvm: cut"));
    // After that nothing more is started.
    await this.up.catch(ignored("microvm: start"));
    const vmm = this.#vmm;
    if (vmm && !(await vmm.kill())) throw new UnconfirmedProcessExitError("firecracker", vmm.pid);
    this.#guest?.transport.close();
    await this.#wayOut?.close();
    await this.#broker?.close();
    rmSync(this.#dir, { recursive: true, force: true });
    this.onGone();
    return vmm?.pid;
  }
}
