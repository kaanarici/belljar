// SPDX-License-Identifier: Apache-2.0
export const REQUEST_HOOK_PATTERNS = [
  { urlPattern: "http://*", requestStage: "Request" },
  { urlPattern: "https://*", requestStage: "Request" },
] as const;
/**
 * Fetch never pauses WebSocket handshakes or frames, and Chrome (158) ignores both
 * `Network.setBlockedURLs` for WebSockets and a CSP added by `Fetch.continueResponse`. Per-URL offline
 * network conditions do refuse a handshake before it leaves the browser, so guarded sessions get ordered
 * rules (first match wins): pass-through for allowed socket origins, then offline for every other socket.
 */
export const SOCKET_RULE = { latency: 0, downloadThroughput: -1, uploadThroughput: -1 } as const;
export const BLOCK_ALL_SOCKETS = [
  { ...SOCKET_RULE, urlPattern: "ws://*:*/*", offline: true },
  { ...SOCKET_RULE, urlPattern: "wss://*:*/*", offline: true },
] as const;
/**
 * Child targets of a read-only page. Dedicated workers' requests pause on the owning page's Fetch (and
 * worker targets have no Fetch domain); OOPIFs, shared workers, and service workers need their own.
 */
export const READ_ONLY_CHILD_TARGET_TYPES = ["iframe", "worker", "shared_worker", "service_worker"] as const;
export const READ_ONLY_CHILD_AUTO_ATTACH = {
  autoAttach: true,
  // Children stay paused until their own Fetch guard is armed; a failed arm leaves them paused (fail closed).
  waitForDebuggerOnStart: true,
  flatten: true,
  filter: READ_ONLY_CHILD_TARGET_TYPES.map((type) => ({ type, exclude: false })),
};

/**
 * Cross-origin iframes and workers attach paused (`waitForDebuggerOnStart: true`) as flat child sessions:
 * Belljar pipelines native CDP identity overrides (and, when a vault is present, arms the secret tripwire)
 * before calling `Runtime.runIfWaitingForDebugger`, so neither a worker's first statement nor a frame's
 * first request ever observes unconfigured identity or slips past secret checks. Belljar still never calls
 * `Runtime.enable` in any page or frame main world.
 */
export const FRAME_CHILD_TARGET_TYPES: ReadonlySet<string> = new Set(READ_ONLY_CHILD_TARGET_TYPES);
export const FRAME_AUTO_ATTACH = {
  autoAttach: true,
  waitForDebuggerOnStart: true,
  flatten: true,
  filter: READ_ONLY_CHILD_TARGET_TYPES.map((type) => ({ type, exclude: false })),
};
/**
 * Shared and service workers are not children of a page target, so only a browser-level auto-attach holds
 * them before their first request. Filtered to those two types: pages and frames keep their own sessions.
 */
export const BROWSER_WORKER_TARGET_TYPES: ReadonlySet<string> = new Set(["shared_worker", "service_worker"]);
export const BROWSER_WORKER_AUTO_ATTACH = {
  autoAttach: true,
  waitForDebuggerOnStart: true,
  flatten: true,
  filter: [...BROWSER_WORKER_TARGET_TYPES].map((type) => ({ type, exclude: false })),
};
export const WORKER_NESTED_AUTO_ATTACH = {
  autoAttach: true,
  waitForDebuggerOnStart: true,
  flatten: true,
  filter: [{ type: "worker", exclude: false }],
};
