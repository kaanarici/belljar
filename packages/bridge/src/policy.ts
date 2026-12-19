import { existsSync, realpathSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import type { ControlRole } from "@belljar/contracts";

export const CDP_FORBIDDEN_ERROR_CODE = -32003;

export interface CdpMethodPolicyOptions {
  role: ControlRole;
  allowRawRuntimeEnable?: boolean;
  allowedDownloadDir?: string;
}

export type CdpPolicyDecision =
  | { allowed: true; targetScope: "browser" | "session" }
  | { allowed: false; code: number; reason: string };

const OBSERVER_READ_ONLY_METHODS = new Set<string>([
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

/** Owner commands that change nothing a page or destination can see; every other owner command is a write. */
export const DRIVER_READS: ReadonlySet<string> = new Set([
  ...OBSERVER_READ_ONLY_METHODS,
  "Target.setAutoAttach",
  "Target.attachToTarget",
  "Target.detachFromTarget",
]);

const BROWSER_SCOPE_DOMAINS = new Set<string>(["Browser", "Target"]);

const BLOCKED_DOMAINS = new Set<string>([
  "SystemInfo",
  "IO",
  "FileSystem",
  "Tracing",
  "Memory",
  "HeapProfiler",
  "Tethering",
  "HeadlessExperimental",
  "DeviceAccess",
  "BluetoothEmulation",
  "PWA",
  "Extensions",
  "Cast",
  "BackgroundService",
  "FedCm",
  "WebAuthn",
  "Fetch",
  "Audits",
  "Profiler",
  "Debugger",
]);

const BLOCKED_METHODS = new Set<string>([
  "Browser.close",
  "Browser.crash",
  "Browser.crashGpuProcess",
  "Browser.executeBrowserCommand",
  "Browser.getBrowserCommandLine",
  "Browser.getHistogram",
  "Browser.getHistograms",
  "Browser.setDockTile",
  "Target.exposeDevToolsProtocol",
  "Target.setRemoteLocations",
  "Target.createBrowserContext",
  "Target.disposeBrowserContext",
  "Page.addCompilationCache",
  "Page.handleFileChooser",
  "Input.setInterceptDrags",
  "DOM.getFileInfo",
  "Network.setRequestInterception",
  "Network.continueInterceptedRequest",
]);

const OWNER_ALLOWED_BROWSER_METHODS = new Set<string>(["Browser.getVersion", "Browser.setDownloadBehavior"]);

const OWNER_ALLOWED_TARGET_METHODS = new Set<string>([
  "Target.getTargets",
  "Target.getTargetInfo",
  "Target.getBrowserContexts",
  "Target.setDiscoverTargets",
  "Target.attachToTarget",
  "Target.detachFromTarget",
  "Target.setAutoAttach",
  "Target.activateTarget",
  "Target.createTarget",
  "Target.closeTarget",
]);

const OWNER_ALLOWED_SESSION_DOMAINS = new Set<string>([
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

function isPathWithinDirectory(candidatePath: string, allowedDir: string): boolean {
  if (candidatePath.includes("\0") || allowedDir.includes("\0")) return false;
  const base = resolve(allowedDir);
  const target = resolve(candidatePath);
  if (target !== base && !target.startsWith(`${base}${sep}`)) return false;
  if (!existsSync(base)) return true;
  const realBase = realpathSync(base);
  let probe = target;
  while (!existsSync(probe)) {
    const parent = dirname(probe);
    if (parent === probe) return false;
    probe = parent;
  }
  const realProbe = realpathSync(probe);
  return realProbe === realBase || realProbe.startsWith(`${realBase}${sep}`);
}

function evaluateDragEventPolicy(params: Record<string, unknown> | undefined): CdpPolicyDecision {
  const data = params?.data;
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return deny('CDP method "Input.dispatchDragEvent" requires a drag data object');
  }
  const dragData = data as Record<string, unknown>;
  if (dragData.files !== undefined) {
    if (!Array.isArray(dragData.files) || dragData.files.length > 0) {
      return deny('CDP method "Input.dispatchDragEvent" cannot attach host files via data.files');
    }
  }
  if (dragData.items !== undefined) {
    if (!Array.isArray(dragData.items)) {
      return deny('CDP method "Input.dispatchDragEvent" requires data.items to be an array');
    }
    for (const item of dragData.items) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        return deny('CDP method "Input.dispatchDragEvent" contains an invalid drag item');
      }
      const rec = item as Record<string, unknown>;
      const baseUrl = typeof rec.baseURL === "string" ? rec.baseURL.trim() : "";
      const mime = typeof rec.mimeType === "string" ? rec.mimeType.toLowerCase() : "";
      const itemData = typeof rec.data === "string" ? rec.data : "";
      if (
        /^file:/i.test(baseUrl) ||
        ((mime.includes("uri-list") || mime.includes("moz-url")) && /(?:^|\r?\n)\s*file:/i.test(itemData))
      ) {
        return deny('CDP method "Input.dispatchDragEvent" cannot reference file: URIs');
      }
    }
  }
  return { allowed: true, targetScope: "session" };
}

function isAllowedNavigationUrl(rawUrl: unknown): boolean {
  if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) return false;
  if (rawUrl === "about:blank") return true;
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function deny(reason: string): CdpPolicyDecision {
  return { allowed: false, code: CDP_FORBIDDEN_ERROR_CODE, reason };
}

export function evaluateCdpPolicy(
  method: string,
  params: Record<string, unknown> | undefined,
  options: CdpMethodPolicyOptions,
): CdpPolicyDecision {
  const dotIdx = method.indexOf(".");
  if (dotIdx <= 0 || dotIdx === method.length - 1) {
    return deny(`Invalid CDP method "${method}"`);
  }
  const domain = method.slice(0, dotIdx);

  if (options.role === "observer") {
    if (!OBSERVER_READ_ONLY_METHODS.has(method)) {
      return deny(`CDP method "${method}" is forbidden for observer role`);
    }
    return {
      allowed: true,
      targetScope: BROWSER_SCOPE_DOMAINS.has(domain) ? "browser" : "session",
    };
  }

  if (method === "Runtime.enable" && !options.allowRawRuntimeEnable) {
    return deny(
      'CDP method "Runtime.enable" is disabled on this quiet CDP bridge (set allowRawRuntimeEnable: true to opt in)',
    );
  }

  if (method === "Audits.enable" || method === "Performance.enable") {
    if (options.allowRawRuntimeEnable) {
      return { allowed: true, targetScope: "session" };
    }
    return deny(`CDP method "${method}" is disabled on this quiet CDP bridge (requires compat mode)`);
  }

  if (domain === "Extensions") {
    return deny(`extension_confinement_unavailable: CDP method "${method}" requires confined extension mode`);
  }

  if (BLOCKED_DOMAINS.has(domain) || BLOCKED_METHODS.has(method)) {
    return deny(`CDP method "${method}" is blocked by host-isolation policy`);
  }

  if (method === "Browser.setDownloadBehavior" || method === "Page.setDownloadBehavior") {
    const behavior = typeof params?.behavior === "string" ? params.behavior : "";
    const downloadPath = typeof params?.downloadPath === "string" ? params.downloadPath : undefined;
    if (behavior === "deny" || (behavior === "default" && !downloadPath)) {
      return {
        allowed: true,
        targetScope: domain === "Browser" ? "browser" : "session",
      };
    }
    if (!options.allowedDownloadDir || !downloadPath) {
      return deny(`CDP method "${method}" requires a downloadPath inside the lease download directory`);
    }
    if (!isPathWithinDirectory(downloadPath, options.allowedDownloadDir)) {
      return deny(`CDP method "${method}" downloadPath escapes lease download directory`);
    }
    return {
      allowed: true,
      targetScope: domain === "Browser" ? "browser" : "session",
    };
  }

  if (method === "DOM.setFileInputFiles") {
    const files = Array.isArray(params?.files) ? params.files : null;
    if (!options.allowedDownloadDir || !files) {
      return deny('CDP method "DOM.setFileInputFiles" is blocked outside lease directory');
    }
    for (const file of files) {
      if (typeof file !== "string" || !isPathWithinDirectory(file, options.allowedDownloadDir)) {
        return deny('CDP method "DOM.setFileInputFiles" path escapes lease directory');
      }
    }
    return { allowed: true, targetScope: "session" };
  }

  if (method === "Input.dispatchDragEvent") {
    return evaluateDragEventPolicy(params);
  }

  if (method === "Page.navigate" || method === "Target.createTarget") {
    const targetUrl = params?.url;
    if (method === "Page.navigate" || targetUrl !== undefined) {
      if (!isAllowedNavigationUrl(targetUrl)) {
        return deny(`CDP method "${method}" only permits http(s) and about:blank URLs`);
      }
    }
  }

  if (domain === "Browser") {
    if (!OWNER_ALLOWED_BROWSER_METHODS.has(method)) {
      return deny(`CDP method "${method}" is blocked by host-isolation policy`);
    }
    return { allowed: true, targetScope: "browser" };
  }

  if (domain === "Target") {
    if (!OWNER_ALLOWED_TARGET_METHODS.has(method)) {
      return deny(`CDP method "${method}" is blocked by host-isolation policy`);
    }
    return { allowed: true, targetScope: "browser" };
  }

  if (OWNER_ALLOWED_SESSION_DOMAINS.has(domain)) {
    return { allowed: true, targetScope: "session" };
  }

  return deny(`CDP domain "${domain}" is not permitted on this bridge`);
}

export function isObserverAllowedEvent(method: string): boolean {
  return method.startsWith("Page.") || method.startsWith("DOM.") || method.startsWith("CSS.");
}

export function redactBridgeUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl, "http://127.0.0.1");
    for (const key of ["token", "ticket", "access_token", "auth", "key", "secret"]) {
      if (parsed.searchParams.has(key)) {
        parsed.searchParams.set(key, "[REDACTED]");
      }
    }
    return rawUrl.startsWith("http://") ||
      rawUrl.startsWith("https://") ||
      rawUrl.startsWith("ws://") ||
      rawUrl.startsWith("wss://")
      ? parsed.toString()
      : `${parsed.pathname}${parsed.search}`;
  } catch {
    return rawUrl.replace(/([?&](?:token|ticket|access_token|auth|key|secret)=)[^&#]*/gi, "$1[REDACTED]");
  }
}
