// SPDX-License-Identifier: Apache-2.0
// A Chrome process and a proxy of its own. Until it is lent out, that proxy lets nothing through.
import type * as Contracts from "@belljar/contracts";
import { ignored, takeTurn, UnconfirmedProcessExitError } from "@belljar/contracts";
import { type CdpSendOptions, createPipeTransport, QuietCdpClient } from "./cdp.ts";
import { type LaunchedChrome, launchChrome } from "./chrome.ts";
import { inspectChromeBinary } from "./chrome-binary.ts";
import { HostEgressBroker } from "./egress.ts";
import { loadConfinedExtensions } from "./extensions.ts";
import { applyIdentity, buildCoherentIdentity, extractFullBrowserVersion } from "./identity.ts";
import type { Bound, BrowserLease, Machine } from "./lease.ts";
import type { Kind } from "./lease-provider.ts";
import { tracePipe } from "./pipe-trace.ts";
import { type Attached, HOLD_EXTENSIONS, NO_REQUESTS } from "./targets.ts";

const STARTUP_TIMEOUT_MS = 15_000;
const STDERR_SHOWN = 600;

export interface ChromeMachineOptions {
  executablePath?: string;
  graphicsMode?: Contracts.ChromeGraphicsMode;
  displayMode?: Contracts.ChromeDisplayMode;
  /** More Chrome switches, for example for a patched build. Those that keep a session apart are refused. */
  extraChromeArgs?: readonly string[];
  slotStartupTimeoutMs?: number;
  upstreamProxy?: Contracts.UpstreamProxyConfig;
  fallbackUpstreamProxies?: readonly Contracts.UpstreamProxyConfig[];
  /** A company's certificate authorities, trusted by Chrome and for the way to an HTTPS proxy. */
  caBundlePem?: string | readonly string[];
  onExfilAttempt?: (event: Contracts.ExfilAttemptEvent) => void;
}

export interface ChromeKind extends Kind {
  readonly profile: Contracts.RenderProfile;
  readonly spkiPins: readonly string[];
  readonly hasExtensions: boolean;
}

/** What is known of one that is up. */
interface Up {
  readonly cdp: QuietCdpClient;
  readonly sessionId: string;
  /** Its first page answers. The lease's own commands can be on their way before that. */
  readonly page: Promise<{ readonly mainFrameId: string }>;
  readonly userAgent: string;
  readonly engineVersion: string;
  readonly engineDigest: string;
}

export class ChromeMachine implements Machine {
  readonly isolation = "process_single_use";
  readonly up: Promise<Up>;
  #broker?: HostEgressBroker;
  #chrome?: LaunchedChrome;
  #cdp?: QuietCdpClient;
  readonly #calledOff = new AbortController();
  #ending?: Promise<number | undefined>;

  constructor(
    private readonly options: ChromeMachineOptions,
    private readonly kind: ChromeKind,
    readonly isWarm: boolean,
    private readonly onGone: () => void,
    private readonly turn: Promise<void>,
  ) {
    this.up = this.#start();
    this.up.catch(ignored("chrome: start"));
  }

  get pid(): number | undefined {
    return this.#chrome?.pid;
  }
  get isAlive(): boolean {
    return this.#cdp?.isClosed === false;
  }

  /** For commands that belong to its start: they end with the time for it, or with the machine. */
  #limits(): () => CdpSendOptions {
    const { slotStartupTimeoutMs = STARTUP_TIMEOUT_MS } = this.options;
    const deadline = Date.now() + Math.max(50, slotStartupTimeoutMs);
    return () => ({ timeoutMs: deadline - Date.now(), signal: this.#calledOff.signal });
  }

  async #start(): Promise<Up> {
    const { kind, options } = this;
    const { upstreamProxy, fallbackUpstreamProxies, caBundlePem, onExfilAttempt } = options;
    await takeTurn(this.turn, this.#calledOff.signal);
    const limits = this.#limits();
    const proxy = { upstreamProxy, fallbackUpstreamProxies, caBundlePem, onExfilAttempt };
    this.#broker = await HostEgressBroker.start(proxy);
    this.#calledOff.signal.throwIfAborted();
    // Chrome updates itself under a running daemon, and its user agent has to name the new version.
    const { executablePath, major, version, digest } = inspectChromeBinary(options.executablePath);
    const { graphicsMode, displayMode, extraChromeArgs: extraArgs } = options;
    const chrome = launchChrome({
      executablePath,
      major,
      ...kind,
      proxyPort: this.#broker.port,
      caBundlePem,
      graphicsMode,
      displayMode,
      extraArgs,
    });
    this.#chrome = chrome;
    const cdp = new QuietCdpClient(tracePipe(createPipeTransport(chrome.writePipe, chrome.readPipe)));
    this.#cdp = cdp;
    try {
      type Target = { targetId: string; type: string };
      // Chrome answers nothing before its first page is there.
      const [{ product, userAgent }, { targetInfos }] = await Promise.all([
        cdp.send<{ product: string; userAgent: string }>("Browser.getVersion", undefined, limits()),
        cdp.send<{ targetInfos: Target[] }>("Target.getTargets", undefined, limits()),
      ]);
      const blank = { url: "about:blank" };
      const first =
        targetInfos.find(({ type }) => type === "page") ??
        (await cdp.send<Target>("Target.createTarget", blank, limits()));
      const params = { targetId: first.targetId, flatten: true };
      const { sessionId } = await cdp.send<{ sessionId: string }>("Target.attachToTarget", params, limits());
      // Its renderer is warm before anybody waits for it.
      const page = Promise.all([
        cdp.send<{ frameTree: { frame: { id: string } } }>("Page.getFrameTree", undefined, {
          ...limits(),
          sessionId,
        }),
        cdp.send("Page.enable", undefined, { ...limits(), sessionId }),
        cdp.send("Network.enable", { maxPostDataSize: 0 }, { ...limits(), sessionId }),
      ]).then(([{ frameTree }]) => ({ mainFrameId: frameTree.frame.id }));
      page.catch(ignored("chrome: first page"));
      const engineVersion = extractFullBrowserVersion(product) || version;
      return {
        cdp,
        sessionId,
        page,
        userAgent,
        engineVersion,
        engineDigest: digest,
      };
    } catch (error) {
      const complaint = chrome.stderrTail().slice(-STDERR_SHOWN);
      if (!complaint || !(error instanceof Error)) throw error;
      throw new Error(`${error.message}; chrome stderr: ${complaint}`, { cause: error });
    }
  }

  async bind({ leaseId, generation, spec, vault }: BrowserLease): Promise<Bound> {
    const { renderProfile, egressPolicy, upstreamProxy, stagedExtensionDirs = [] } = spec;
    const { cdp, userAgent, page, ...tab } = await this.up;
    const broker = this.#broker as HostEgressBroker;
    const apart = stagedExtensionDirs.length
      ? await this.#loadExtensions(cdp, stagedExtensionDirs)
      : undefined;
    const bound = {
      cdp,
      broker,
      ...tab,
      preEnabled: !apart,
      ...apart,
    };
    const identity = buildCoherentIdentity(bound.engineVersion, userAgent, renderProfile);
    const [{ mainFrameId }] = await Promise.all([
      page,
      applyIdentity(cdp, { sessionId: bound.sessionId, type: "page" }, identity, renderProfile),
    ]);
    // Chrome calls home as it starts. Any sooner, and that would leave and be on the lease's bill.
    broker.bind(leaseId, generation, egressPolicy, upstreamProxy, vault);
    return { ...bound, identity, initialMainFrameId: apart ? undefined : mainFrameId };
  }

  /** Extensions work outside the lease's pages, which get a context of their own to be told apart by. */
  async #loadExtensions(cdp: QuietCdpClient, dirs: readonly string[]) {
    const limits = this.#limits();
    const { browserContextId } = await cdp.send("Target.createBrowserContext", undefined, limits());
    const blank = { url: "about:blank", browserContextId };
    const { targetId } = await cdp.send("Target.createTarget", blank, limits());
    const params = { targetId, flatten: true };
    const { sessionId } = await cdp.send<{ sessionId: string }>("Target.attachToTarget", params, limits());
    // What they start is held until the session watches it.
    const early: Attached[] = [];
    const off = cdp.on("Target.attachedToTarget", (attached, parentId) => {
      if (parentId === undefined) early.push(attached as unknown as Attached);
    });
    await cdp.send("Fetch.enable", { patterns: NO_REQUESTS }, limits());
    await cdp.send("Target.setAutoAttach", HOLD_EXTENSIONS, limits());
    await loadConfinedExtensions(cdp, dirs, limits());
    const takeEarlyTargets = () => {
      off();
      return early.splice(0);
    };
    return { sessionId, takeEarlyTargets };
  }

  readonly rotateProxy: HostEgressBroker["rotateProxy"] = (...change) =>
    (this.#broker as HostEgressBroker).rotateProxy(...change);

  cut(): void {
    this.#broker?.revoke();
    this.#cdp?.close();
  }

  destroy(): Promise<number | undefined> {
    this.#ending ??= this.#end().catch((error) => {
      this.#ending = undefined;
      throw error;
    });
    return this.#ending;
  }
  async #end(): Promise<number | undefined> {
    this.#calledOff.abort(new Error("the browser is being taken down"));
    // After that nothing more is started.
    await this.up.catch(ignored("chrome: start"));
    this.cut();
    const chrome = this.#chrome;
    if (chrome && !(await chrome.kill())) throw new UnconfirmedProcessExitError("chrome", chrome.pid);
    await this.#broker?.close();
    this.onGone();
    return chrome?.pid;
  }
}
