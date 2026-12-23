// SPDX-License-Identifier: Apache-2.0
// Which raw CDP commands a driver may send to a lease's browser, and which of those are writes.
import { existsSync, realpathSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { type ControlRole, record } from "@belljar/contracts";

export type Params = Readonly<Record<string, unknown>>;

/** Nothing a page or its server can notice. */
const OBSERVER_COMMANDS = new Set([
  "Browser.getVersion",
  "Target.getTargets",
  "Target.getTargetInfo",
  "Target.getBrowserContexts",
  "Target.setDiscoverTargets",
  "Page.getFrameTree",
  "Page.getLayoutMetrics",
  "Page.getNavigationHistory",
  "Page.captureScreenshot",
  "DOM.getDocument",
  "DOM.describeNode",
  "DOM.getOuterHTML",
  "DOM.getAttributes",
  "DOM.getBoxModel",
  "DOM.querySelector",
  "DOM.querySelectorAll",
  "Accessibility.getFullAXTree",
  "Accessibility.getPartialAXTree",
  "CSS.getComputedStyleForNode",
  "CSS.getMatchedStylesForNode",
  "Network.getResponseBody",
  "Network.getRequestPostData",
]);
/** Everything else an owner sends counts as a write. */
export const READS: ReadonlySet<string> = new Set([
  ...OBSERVER_COMMANDS,
  "Target.setAutoAttach",
  "Target.attachToTarget",
  "Target.detachFromTarget",
]);
const OWNER_BROWSER_COMMANDS = new Set([
  "Browser.getVersion",
  "Browser.setDownloadBehavior",
  "Target.getTargets",
  "Target.getTargetInfo",
  "Target.getBrowserContexts",
  "Target.setDiscoverTargets",
  "Target.setAutoAttach",
  "Target.attachToTarget",
  "Target.detachFromTarget",
  "Target.activateTarget",
  "Target.createTarget",
  "Target.closeTarget",
]);
const OWNER_DOMAINS = new Set([
  "Page",
  "DOM",
  "Runtime",
  "Input",
  "Network",
  "Emulation",
  "Accessibility",
  "CSS",
  "DOMSnapshot",
  "Overlay",
  "Log",
  "Inspector",
  "Security",
  "Storage",
]);
/** They reach the host's files, or requests that Belljar itself has to see. */
const NEVER = new Set([
  "Page.addCompilationCache",
  "Page.handleFileChooser",
  "Input.setInterceptDrags",
  "DOM.getFileInfo",
  "Network.setRequestInterception",
  "Network.continueInterceptedRequest",
  "Network.loadNetworkResource",
]);
/** Playwright sends these, and pages can tell. */
const PLAYWRIGHT_ONLY = new Set(["Runtime.enable", "Audits.enable", "Performance.enable"]);

export class CommandRefused extends Error {}
const refuse = (reason: string): never => {
  throw new CommandRefused(reason);
};

function isInside(dir: string, path: string): boolean {
  if (path.includes("\0")) return false;
  const target = resolve(path);
  let existing = target;
  while (!existsSync(existing)) existing = dirname(existing);
  const isUnder = (root: string, candidate: string) =>
    candidate === root || candidate.startsWith(`${root}${sep}`);
  return isUnder(resolve(dir), target) && isUnder(realpathSync(dir), realpathSync(existing));
}

const isPageUrl = (url: unknown) =>
  url === "about:blank" || /^https?:$/.test(URL.parse(String(url))?.protocol ?? "");

/** A dragged file would be read from this machine. */
function carriesFiles(drag: Params | undefined): boolean {
  const { files = [], items = [] } = drag ?? {};
  if (!drag || !Array.isArray(files) || files.length || !Array.isArray(items)) return true;
  return items.some((item) => {
    const { baseURL, mimeType, data } = record(item) ?? {};
    const isLinkList = /uri-list|moz-url/i.test(String(mimeType));
    return /^\s*file:/i.test(String(baseURL)) || (isLinkList && /(?:^|\n)\s*file:/i.test(String(data)));
  });
}

export interface PolicyOptions {
  readonly role: ControlRole;
  readonly allowRawRuntimeEnable?: boolean;
  /** Where the lease's downloads and uploads are. */
  readonly allowedDownloadDir?: string;
}

/** The command as the browser gets it. Throws when this driver may not send it. */
export function vetCommand(
  method: string,
  params: Params,
  { role, allowRawRuntimeEnable, allowedDownloadDir }: PolicyOptions,
): { readonly method: string; readonly params: Params } {
  const command = { method, params };
  if (role === "observer")
    return OBSERVER_COMMANDS.has(method)
      ? command
      : refuse(`CDP method "${method}" is forbidden for observer role`);
  const [domain = ""] = method.split(".", 1);
  if (domain === "Extensions")
    refuse(`extension_confinement_unavailable: "${method}" requires confined extension mode`);
  if (PLAYWRIGHT_ONLY.has(method))
    return allowRawRuntimeEnable
      ? command
      : refuse(`CDP method "${method}" is disabled on a quiet endpoint; ask for compatibility "playwright"`);
  if (!OWNER_BROWSER_COMMANDS.has(method) && (!OWNER_DOMAINS.has(domain) || NEVER.has(method)))
    refuse(`CDP method "${method}" is blocked by host-isolation policy`);
  switch (method) {
    case "Browser.setDownloadBehavior":
    case "Page.setDownloadBehavior": {
      const { behavior, downloadPath: _ownPath, ...rest } = params;
      if (behavior !== "allow" && behavior !== "allowAndName")
        return { method, params: { behavior, ...rest } };
      // `allow` and the page's own command save under the site's file name: a second download of that name
      // would replace the first, and a half-written file would look finished.
      const named = { behavior: "allowAndName", eventsEnabled: true, downloadPath: allowedDownloadDir };
      if (allowedDownloadDir) return { method: "Browser.setDownloadBehavior", params: { ...rest, ...named } };
      // Playwright asks before anything else, and cannot connect when that is refused.
      if (allowRawRuntimeEnable) return { method, params: { ...rest, behavior: "deny" } };
      return refuse(`CDP method "${method}" needs the session's download folder: enable downloads first`);
    }
    case "DOM.setFileInputFiles": {
      const { files } = params;
      const areInside =
        allowedDownloadDir &&
        Array.isArray(files) &&
        files.every((file) => typeof file === "string" && isInside(allowedDownloadDir, file));
      if (!areInside) refuse('CDP method "DOM.setFileInputFiles" path escapes lease directory');
      return command;
    }
    case "Input.dispatchDragEvent":
      if (carriesFiles(record(params.data)))
        refuse('CDP method "Input.dispatchDragEvent" cannot carry host files');
      return command;
    case "Page.navigate":
    case "Target.createTarget":
      if (!isPageUrl(params.url ?? (method === "Page.navigate" ? "" : "about:blank")))
        refuse(`CDP method "${method}" only permits http(s) and about:blank URLs`);
  }
  return command;
}

export const isObserverEvent = (method: string): boolean => /^(?:Page|DOM|CSS)\./.test(method);
