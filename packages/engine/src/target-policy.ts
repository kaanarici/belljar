// SPDX-License-Identifier: Apache-2.0
export const REQUEST_HOOK_PATTERNS = [
  { urlPattern: "http://*", requestStage: "Request" },
  { urlPattern: "https://*", requestStage: "Request" },
] as const;
/** Keeps a session's Fetch enabled without pausing anything. */
export const NO_REQUESTS = [{ urlPattern: "belljar-none:" }] as const;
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

const autoAttach = (types: Iterable<string>) => ({
  autoAttach: true,
  waitForDebuggerOnStart: true,
  flatten: true,
  filter: [...types].map((type) => ({ type, exclude: false })),
});

/**
 * Cross-origin iframes and workers of a lease tab attach paused as flat child sessions: Belljar pipelines
 * native CDP identity overrides (and, read-only or with a vault, arms the child's own Fetch and socket
 * guard) before `Runtime.runIfWaitingForDebugger`, so neither a worker's first statement nor a frame's first
 * request observes unconfigured identity or slips past the guard. A failed arm leaves the child paused (fail
 * closed). Dedicated workers' requests pause on the owning page's Fetch (worker targets have no Fetch domain).
 */
export const CHILD_TARGET_TYPES: ReadonlySet<string> = new Set([
  "iframe",
  "worker",
  "shared_worker",
  "service_worker",
]);
export const CHILD_AUTO_ATTACH = autoAttach(CHILD_TARGET_TYPES);
/**
 * Shared and service workers, and the tabs a page opens, are not children of a page target, so only a browser-level
 * auto-attach holds them before their first request. It has to name pages: with one that leaves them out, Chrome
 * never returns from a `window.open` that keeps its opener.
 */
export const BROWSER_WORKER_TARGET_TYPES: ReadonlySet<string> = new Set(["shared_worker", "service_worker"]);
export const BROWSER_TARGET_TYPES: ReadonlySet<string> = new Set([...BROWSER_WORKER_TARGET_TYPES, "page"]);
export const BROWSER_AUTO_ATTACH = autoAttach(BROWSER_TARGET_TYPES);
/** Extension leases run in a single-use Chrome; hold workers, background pages, and extension/default-context pages before JS executes. */
export const EXTENSION_TARGET_TYPES: ReadonlySet<string> = new Set([
  "shared_worker",
  "service_worker",
  "background_page",
  "page",
]);
export const EXTENSION_AUTO_ATTACH = autoAttach(EXTENSION_TARGET_TYPES);
export const WORKER_NESTED_AUTO_ATTACH = autoAttach(["worker"]);
export const NO_AUTO_ATTACH = { autoAttach: false, waitForDebuggerOnStart: false, flatten: true } as const;
