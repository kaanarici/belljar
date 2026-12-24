// SPDX-License-Identifier: Apache-2.0
// Which commands of the DevTools protocol a program may send. Everything a page can do is allowed. Commands that reach
// beyond the page are refused: to this computer's files, other proxies or the room's own request gate.

/** Protocol domains that act on a single page. */
const PAGE_DOMAINS = new Set(
  `Accessibility Animation Audits CSS CacheStorage Console DOM DOMDebugger DOMSnapshot DOMStorage Debugger Emulation
  EventBreakpoints Fetch HeapProfiler IO IndexedDB Input Inspector LayerTree Log Media Memory Network Overlay Page
  Performance PerformanceTimeline Preload Profiler Runtime Security ServiceWorker Storage WebAudio WebAuthn
  WebMCP`.split(/\s+/),
);
const BROWSER_COMMANDS = new Set(
  `Browser.getVersion Browser.getWindowForTarget Browser.getWindowBounds Browser.setWindowBounds Browser.setPermission
  Browser.grantPermissions Browser.resetPermissions Browser.setDownloadBehavior Browser.cancelDownload Browser.close
  Target.getTargets Target.getTargetInfo Target.getBrowserContexts Target.createBrowserContext Target.createTarget
  Target.disposeBrowserContext Target.setDiscoverTargets Target.setAutoAttach Target.autoAttachRelated
  Target.attachToTarget Target.attachToBrowserTarget Target.detachFromTarget Target.activateTarget
  Target.closeTarget`.split(/\s+/),
);
/** These bypass the request gate, accept any certificate, or write files elsewhere. */
const REFUSED = new Set(
  `Network.loadNetworkResource Security.setIgnoreCertificateErrors Security.handleCertificateError
  Security.setOverrideCertificateErrors Page.setDownloadBehavior`.split(/\s+/),
);
const WEB_PAGE = /^(?:https?|about|data|blob):/i;
const EXTENSION_PAGE = /^chrome-extension:/i;

interface Command {
  readonly method: string;
  readonly params: Readonly<Record<string, unknown>>;
  /** Whether the command is sent to the whole browser and not to a page. */
  readonly isForBrowser: boolean;
  /** Whether the room has an extension, which its client has to be able to find. */
  readonly hasExtension: boolean;
}

/** Returns why a command is refused, or undefined if it is allowed. */
export function whyRefused({ method, params, isForBrowser, hasExtension }: Command): string | undefined {
  const [domain = ""] = method.split(".");
  // At the level of the whole browser, the Fetch domain is how the room itself intercepts requests.
  const isKnown = PAGE_DOMAINS.has(domain)
    ? domain !== "Fetch" || !isForBrowser
    : BROWSER_COMMANDS.has(method);
  const isAboutExtension = hasExtension && method === "Extensions.getExtensions";
  if (REFUSED.has(method) || !(isKnown || isAboutExtension)) return `${method} is not allowed in a room`;
  if (method === "Target.setAutoAttach" || method === "Target.attachToTarget") {
    const isDetaching = params.autoAttach === false;
    return params.flatten === true || isDetaching ? undefined : `${method} needs flatten: true`;
  }
  if ((method === "Page.navigate" || method === "Target.createTarget") && params.url) {
    const url = String(params.url);
    const isPage = WEB_PAGE.test(url) || (hasExtension && EXTENSION_PAGE.test(url));
    return isPage ? undefined : `${url} is not a page of the web`;
  }
  const { files } = (params.data ?? {}) as { files?: unknown[] };
  if (method === "Input.dispatchDragEvent" && files?.length)
    return "A drag cannot carry files: set them on the page's file input";
  return undefined;
}
