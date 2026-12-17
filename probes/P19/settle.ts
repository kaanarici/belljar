// SPDX-License-Identifier: Apache-2.0
// P19 prototype: fixed waits (matched Belljar parent) vs verified destination event
// with conservative uncertain outcome (plus adaptive pre-click stability ablation).

import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { platform } from "node:os";
import { join } from "node:path";

export type SettleArm = "fixed_waits" | "positive_evidence" | "positive_evidence_adaptive";

export type ActionOutcome = "confirmed" | "uncertain" | "suspected_noop" | "refused";

export interface ClickExpectation {
  readonly request?: {
    readonly method?: string;
    readonly path?: string;
    readonly status?: number | "2xx";
  };
  readonly urlContains?: string;
  readonly textContains?: string;
  readonly targetStateChange?: boolean;
  readonly navigation?: boolean;
}

export interface ClickSpec {
  /** Pinned ref (`@eN`) or CSS selector (`#id`). */
  readonly target: string;
  readonly expect?: ClickExpectation;
  /** Maximum settle wait budget in ms (default 2000). */
  readonly settleMaxMs?: number;
  /** Conservative wait before concluding no-op when no positive evidence starts (default 180). */
  readonly conservativeNoopWindowMs?: number;
  /** Fixed quiet window for Arm A (default 50, matching Belljar's settleQuietMs). */
  readonly fixedQuietMs?: number;
  /** Pre-click stability sample duration in ms (default 32, matching Belljar's stabilityMs). */
  readonly stabilityMs?: number;
  /** Optional hook invoked right before mouse dispatch (for deterministic rerender/delay tests). */
  readonly beforeDispatch?: () => Promise<void> | void;
}

export interface ObservedNetRequest {
  readonly requestId: string;
  readonly seq: number;
  readonly method: string;
  readonly url: string;
  readonly origin: string;
  readonly resourceType: string;
  readonly startedAtMs: number;
  status?: number;
  finished: boolean;
  failed: boolean;
  errorText?: string;
  canceled?: boolean;
  finishedAtMs?: number;
}

export interface ClickEvidence {
  readonly reason: string;
  readonly urlChanged: boolean;
  readonly domMutated: boolean;
  readonly checkedFlipped: boolean;
  readonly valueChanged: boolean;
  readonly navCommitted: boolean;
  readonly matchedRequest?: { method: string; url: string; status: number };
  readonly serverRejected?: { method: string; url: string; status: number };
  readonly lostRequests?: Array<{ method: string; url: string; errorText: string }>;
  readonly inFlightCount: number;
  readonly stabilityWaitedMs: number;
}

export interface ClickReceipt {
  readonly arm: SettleArm;
  readonly outcome: ActionOutcome;
  readonly outerMs: number;
  readonly prepareMs: number;
  readonly dispatchMs: number;
  readonly settleMs: number;
  readonly cdpCommands: number;
  readonly evidence: ClickEvidence;
}

export interface ManagedChrome {
  readonly pid: number;
  readonly wsUrl: string;
  readonly profileDir: string;
  kill(): Promise<number[]>;
}

const CHROME_CANDIDATES = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
];

export function detectChromeBinary(): string {
  const candidates = [
    process.env.BELLJAR_CHROME_PATH?.trim(),
    process.env.CHROME_EXECUTABLE_PATH?.trim(),
    ...CHROME_CANDIDATES,
  ].filter((p): p is string => Boolean(p));
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(`No Chrome executable found. Checked: ${candidates.join(", ")}`);
}

export function chromeVersionString(binPath: string): string {
  try {
    return execFileSync(binPath, ["--version"], { encoding: "utf8", timeout: 5000 }).trim();
  } catch {
    return "unknown";
  }
}

export function listDescendantPids(rootPid: number): number[] {
  try {
    const out = execFileSync("ps", ["-axo", "pid=,ppid="], { encoding: "utf8" });
    const children = new Map<number, number[]>();
    const all = new Set<number>();
    for (const line of out.split("\n")) {
      const m = line.trim().match(/^(\d+)\s+(\d+)$/);
      if (!m) continue;
      const pid = Number(m[1]);
      const ppid = Number(m[2]);
      all.add(pid);
      const list = children.get(ppid) ?? [];
      list.push(pid);
      children.set(ppid, list);
    }
    if (!all.has(rootPid)) return [];
    const seen = new Set<number>([rootPid]);
    const queue = [rootPid];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      for (const ch of children.get(cur) ?? []) {
        if (!seen.has(ch)) {
          seen.add(ch);
          queue.push(ch);
        }
      }
    }
    return [...seen];
  } catch {
    return [];
  }
}

export async function launchIsolatedChrome(scratchRoot: string, label: string): Promise<ManagedChrome> {
  const executablePath = detectChromeBinary();
  const profileDir = join(scratchRoot, `chrome-${label}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
  const tempHome = join(profileDir, "home");
  const userDataDir = join(profileDir, "profile");
  mkdirSync(tempHome, { recursive: true, mode: 0o700 });
  mkdirSync(userDataDir, { recursive: true, mode: 0o700 });

  const args = [
    "--headless=new",
    "--remote-debugging-port=0",
    "--remote-debugging-address=127.0.0.1",
    `--user-data-dir=${userDataDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-sync",
    "--metrics-recording-only",
    "--disable-default-apps",
    "--mute-audio",
    "--password-store=basic",
    ...(platform() === "darwin" ? ["--use-mock-keychain"] : []),
    "about:blank",
  ];

  const child: ChildProcess = spawn(executablePath, args, {
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin:/usr/local/bin",
      HOME: tempHome,
      TMPDIR: profileDir,
      XDG_CONFIG_HOME: tempHome,
      XDG_CACHE_HOME: tempHome,
    },
    detached: true,
  });

  if (child.pid === undefined) {
    rmSync(profileDir, { recursive: true, force: true });
    throw new Error("Failed to spawn Chrome");
  }
  const pid = child.pid;
  let exited = false;
  const exitPromise = new Promise<void>((resolve) => {
    child.once("exit", () => {
      exited = true;
      resolve();
    });
    child.once("error", () => {
      exited = true;
      resolve();
    });
  });

  const wsUrl = await new Promise<string>((resolve, reject) => {
    let stderrBuf = "";
    const timer = setTimeout(() => {
      reject(new Error(`Chrome did not publish DevTools WS within 15s: ${stderrBuf.slice(-400)}`));
    }, 15_000);
    const onData = (chunk: Buffer) => {
      stderrBuf += chunk.toString("utf8");
      const m = stderrBuf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m?.[1]) {
        clearTimeout(timer);
        child.stderr?.off("data", onData);
        resolve(m[1]);
      }
    };
    child.stderr?.on("data", onData);
    exitPromise.then(() => {
      clearTimeout(timer);
      reject(new Error(`Chrome exited prematurely: ${stderrBuf.slice(-400)}`));
    });
  });

  const kill = async (): Promise<number[]> => {
    const pids = listDescendantPids(pid);
    if (!exited) {
      try {
        process.kill(-pid, "SIGTERM");
      } catch {
        try {
          process.kill(pid, "SIGTERM");
        } catch {}
      }
      await Promise.race([exitPromise, new Promise((r) => setTimeout(r, 1200))]);
    }
    const survivors = listDescendantPids(pid);
    for (const spid of survivors) {
      try {
        process.kill(spid, "SIGKILL");
      } catch {}
    }
    if (survivors.length > 0) {
      await new Promise((r) => setTimeout(r, 150));
    }
    const finalSurvivors = listDescendantPids(pid);
    rmSync(profileDir, { recursive: true, force: true });
    return finalSurvivors;
  };

  return { pid, wsUrl, profileDir, kill };
}

interface PendingCmd {
  resolve: (value: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  method: string;
  startedMs: number;
}

export class P19CdpClient {
  private readonly ws: WebSocket;
  private nextId = 1;
  private readonly pending = new Map<number, PendingCmd>();
  private readonly listeners = new Map<string, Set<(params: Record<string, unknown>, sessionId?: string) => void>>();
  private closed = false;

  public commandCount = 0;
  public readonly methodRtts = new Map<string, number[]>();

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener("message", (ev) => {
      const raw = typeof ev.data === "string" ? ev.data : new TextDecoder().decode(ev.data as ArrayBuffer);
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        return;
      }
      if (typeof msg.id === "number") {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        const dt = performance.now() - entry.startedMs;
        const arr = this.methodRtts.get(entry.method) ?? [];
        arr.push(dt);
        this.methodRtts.set(entry.method, arr);
        if (msg.error) {
          const e = msg.error as { message?: string; code?: number };
          entry.reject(new Error(`CDP ${entry.method} failed (${e.code ?? "?"}): ${e.message ?? "unknown"}`));
        } else {
          entry.resolve((msg.result as Record<string, unknown>) ?? {});
        }
        return;
      }
      if (typeof msg.method === "string") {
        const set = this.listeners.get(msg.method);
        if (!set || set.size === 0) return;
        const params = (msg.params as Record<string, unknown>) ?? {};
        const sid = typeof msg.sessionId === "string" ? msg.sessionId : undefined;
        for (const fn of [...set]) {
          try {
            fn(params, sid);
          } catch {}
        }
      }
    });
    ws.addEventListener("close", () => {
      this.closed = true;
      for (const [, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(new Error("CDP connection closed"));
      }
      this.pending.clear();
    });
  }

  static async connect(wsUrl: string): Promise<P19CdpClient> {
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("CDP WS connect timeout")), 10_000);
      ws.addEventListener("open", () => {
        clearTimeout(timer);
        resolve();
      });
      ws.addEventListener("error", (ev) => {
        clearTimeout(timer);
        reject(new Error(`CDP WS connect error: ${String(ev)}`));
      });
    });
    return new P19CdpClient(ws);
  }

  on(method: string, fn: (params: Record<string, unknown>, sessionId?: string) => void): () => void {
    let set = this.listeners.get(method);
    if (!set) {
      set = new Set();
      this.listeners.set(method, set);
    }
    set.add(fn);
    return () => {
      set?.delete(fn);
    };
  }

  send(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
    timeoutMs = 15_000,
  ): Promise<Record<string, unknown>> {
    if (this.closed) return Promise.reject(new Error(`CDP closed before ${method}`));
    const id = this.nextId++;
    this.commandCount++;
    const startedMs = performance.now();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method, startedMs });
      const payload: Record<string, unknown> = { id, method, params };
      if (sessionId) payload.sessionId = sessionId;
      this.ws.send(JSON.stringify(payload));
    });
  }

  close(): void {
    this.closed = true;
    try {
      this.ws.close();
    } catch {}
  }
}

const THIRD_PARTY_TELEMETRY_RE =
  /(?:^|[/._-])(?:analytics|telemetry|beacon|collect|pixel|track(?:ing)?|metrics|log|events?|gtag)(?:[/._?-]|$)/i;

function safeOrigin(url: string): string {
  try {
    return new URL(url).origin.toLowerCase();
  } catch {
    return "";
  }
}

function safePath(url: string): string {
  try {
    const u = new URL(url);
    return `${u.pathname}${u.search}`;
  } catch {
    return url;
  }
}

function isTelemetry(r: ObservedNetRequest, pageOrigin: string): boolean {
  const rt = r.resourceType.toLowerCase();
  if (rt === "ping" || rt === "beacon") return true;
  if (!pageOrigin || !r.origin || r.origin === pageOrigin) return false;
  return rt === "image" || rt === "other" || THIRD_PARTY_TELEMETRY_RE.test(safePath(r.url));
}

function isApiResource(r: ObservedNetRequest): boolean {
  const rt = r.resourceType.toLowerCase();
  return rt === "xhr" || rt === "fetch";
}

function statusMatches(expected: number | "2xx" | undefined, status: number): boolean {
  if (expected === undefined) return status >= 200 && status < 400;
  if (typeof expected === "number") return status === expected;
  return status >= 200 && status < 300;
}

function requestMatches(
  req: NonNullable<ClickExpectation["request"]>,
  r: ObservedNetRequest,
): { shapeMatch: boolean; statusMatch: boolean } {
  const methodOk = !req.method || req.method.toUpperCase() === r.method.toUpperCase();
  const pathOk = !req.path || safePath(r.url).includes(req.path);
  const shapeMatch = methodOk && pathOk;
  const statusMatch = shapeMatch && r.status !== undefined && statusMatches(req.status, r.status);
  return { shapeMatch, statusMatch };
}

function isContextDestroyedError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return (
    msg.includes("execution context was destroyed") ||
    msg.includes("cannot find context with specified id") ||
    msg.includes("inspected target navigated") ||
    msg.includes("context with specified id")
  );
}

// Isolated-world helper script: ref pinning, hit testing, Belljar WAIT_QUIET, and passive layout tracker.
const ISOLATED_HELPER_SOURCE = `(() => {
  if (globalThis.__p19Installed) return true;
  globalThis.__p19Installed = true;
  globalThis.__p19Refs = new Map();
  globalThis.__p19Rects = new Map();
  globalThis.__p19LastTargetMutMs = 0;
  globalThis.__p19LastMutByNode = new WeakMap();

  const tagOf = (el) => String(el?.tagName || "").toUpperCase();
  const isConnected = (el) => Boolean(el && el.isConnected);
  const isDisabled = (el) => Boolean(el && (el.disabled || el.getAttribute?.("aria-disabled") === "true"));
  const isVisible = (el) => {
    if (!el || !el.isConnected) return false;
    const cs = getComputedStyle(el);
    if (cs.display === "none" || cs.visibility === "hidden" || Number(cs.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const rectOf = (el) => {
    const r = el.getBoundingClientRect();
    return {
      x: r.left,
      y: r.top,
      width: r.width,
      height: r.height,
      cx: r.left + r.width / 2,
      cy: r.top + r.height / 2,
    };
  };
  const activeDesc = () => {
    const a = document.activeElement;
    if (!a) return "";
    return tagOf(a) + "#" + (a.id || "") + "@" + (a.getAttribute?.("name") || "");
  };
  const domDigest = () => {
    const body = document.body;
    const text = body ? body.textContent || "" : "";
    const count = document.querySelectorAll("*").length;
    return count + ":" + text.length + ":" + text.slice(0, 120) + ":" + text.slice(-120);
  };
  const isSameOrDesc = (anc, node) => {
    let cur = node;
    let guard = 0;
    while (cur && guard < 64) {
      guard++;
      if (cur === anc) return true;
      cur = cur.parentNode || (cur instanceof ShadowRoot ? cur.host : null);
    }
    return false;
  };
  const checkHit = (el, r) => {
    const hit = document.elementFromPoint(r.cx, r.cy);
    const labelFor = hit && tagOf(hit) === "LABEL" && hit.control === el;
    if (!hit || (!isSameOrDesc(el, hit) && !labelFor)) {
      return { ok: false, reason: "target_occluded", detail: "occluded by " + (hit ? tagOf(hit) + "#" + (hit.id || "") : "none") };
    }
    return { ok: true };
  };
  const hasRunningAnimation = (el) => {
    let cur = el;
    let depth = 0;
    while (cur && depth < 12) {
      depth++;
      if (typeof cur.getAnimations === "function") {
        const anims = cur.getAnimations();
        for (const a of anims) {
          if (a.playState === "running") return true;
        }
      }
      cur = cur.parentElement;
    }
    return false;
  };
  const targetOrAncestorMutatedWithin = (el, windowMs) => {
    const now = performance.now();
    let cur = el;
    let depth = 0;
    while (cur && depth < 12) {
      depth++;
      const t = globalThis.__p19LastMutByNode.get(cur);
      if (t !== undefined && now - t <= windowMs) return true;
      cur = cur.parentElement;
    }
    return false;
  };

  // Passive style/class/layout observer for Arm B2 evidence-gated pre-click stability.
  if (typeof MutationObserver !== "undefined" && document.documentElement) {
    const layoutObs = new MutationObserver((records) => {
      const now = performance.now();
      for (const rec of records) {
        if (rec.type === "attributes" && (rec.attributeName === "style" || rec.attributeName === "class")) {
          globalThis.__p19LastMutByNode.set(rec.target, now);
        } else if (rec.type === "childList") {
          globalThis.__p19LastMutByNode.set(rec.target, now);
          for (const n of rec.addedNodes) {
            if (n.nodeType === 1) globalThis.__p19LastMutByNode.set(n, now);
          }
        }
      }
    });
    layoutObs.observe(document.documentElement, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["style", "class"],
    });
    globalThis.__p19LayoutObs = layoutObs;
  }

  const resolveEl = (target) => {
    if (target.startsWith("@e")) {
      const entry = globalThis.__p19Refs.get(target);
      if (!entry) return { ok: false, reason: "target_not_found", detail: "unknown ref " + target };
      if (!isConnected(entry.el)) {
        // Attempt deterministic rerender re-bind by id if present (matching Belljar rerender survival)
        if (entry.id) {
          const fresh = document.getElementById(entry.id);
          if (fresh && isConnected(fresh) && tagOf(fresh) === entry.tag) {
            entry.el = fresh;
            entry.rect = null; // force stability re-verification after rerender
            return { ok: true, el: fresh, refEntry: entry, rerenderSurvived: true };
          }
        }
        return { ok: false, reason: "node_detached", detail: "detached ref " + target };
      }
      return { ok: true, el: entry.el, refEntry: entry, rerenderSurvived: false };
    }
    const el = document.querySelector(target);
    if (!el) return { ok: false, reason: "target_not_found", detail: "selector not found " + target };
    return { ok: true, el, refEntry: null, rerenderSurvived: false };
  };

  globalThis.__p19Snapshot = () => {
    globalThis.__p19Refs.clear();
    globalThis.__p19Rects.clear();
    const nodes = document.querySelectorAll("button, a[href], input, select, textarea, [role=button], [role=checkbox]");
    const out = [];
    let idx = 0;
    for (const el of nodes) {
      idx++;
      const ref = "@e" + idx;
      const r = rectOf(el);
      const entry = { el, id: el.id || "", tag: tagOf(el), rect: r, capturedAtMs: performance.now() };
      globalThis.__p19Refs.set(ref, entry);
      globalThis.__p19Rects.set(el, r);
      out.push({
        ref,
        id: el.id || "",
        tag: tagOf(el).toLowerCase(),
        text: (el.textContent || "").trim().slice(0, 80),
        x: r.x,
        y: r.y,
        width: r.width,
        height: r.height,
      });
    }
    return { url: location.href, title: document.title || "", nodes: out };
  };

  const installActionObs = (el, target) => {
    try {
      if (globalThis.__p19ActionObs?.observer) globalThis.__p19ActionObs.observer.disconnect();
    } catch {}
    const state = {
      observer: null,
      totalMutations: 0,
      lastMutMs: 0,
      onMut: null,
      targetEl: el,
      target,
    };
    if (typeof MutationObserver !== "undefined" && document.documentElement) {
      const obs = new MutationObserver((records) => {
        const delta = records.length || 1;
        state.totalMutations += delta;
        state.lastMutMs = Date.now();
        if (state.onMut) state.onMut(delta);
      });
      obs.observe(document.documentElement, { childList: true, subtree: true, attributes: true, characterData: true });
      state.observer = obs;
    }
    globalThis.__p19ActionObs = state;
    return state;
  };

  globalThis.__p19PrepareTarget = async (args) => {
    const { target, stabilityMs, adaptiveStability } = args;
    const res = resolveEl(target);
    if (!res.ok) return res;
    const el = res.el;
    if (!isConnected(el)) return { ok: false, reason: "node_detached", detail: "detached" };
    if (isDisabled(el)) return { ok: false, reason: "target_disabled", detail: "disabled" };
    if (!isVisible(el)) return { ok: false, reason: "target_invisible", detail: "invisible" };
    try { el.scrollIntoView({ behavior: "instant", block: "center", inline: "center" }); } catch {}

    const r1 = rectOf(el);
    if (r1.width <= 0 || r1.height <= 0) return { ok: false, reason: "target_invisible", detail: "zero box" };

    let needStabilityWait = stabilityMs > 0;
    if (adaptiveStability && needStabilityWait) {
      const prevRect = res.refEntry?.rect ?? globalThis.__p19Rects.get(el) ?? null;
      const rectMatchesPrev =
        prevRect !== null &&
        Math.abs(r1.x - prevRect.x) <= 1 &&
        Math.abs(r1.y - prevRect.y) <= 1 &&
        Math.abs(r1.width - prevRect.width) <= 1 &&
        Math.abs(r1.height - prevRect.height) <= 1;
      const animating = hasRunningAnimation(el);
      const recentlyMutated = targetOrAncestorMutatedWithin(el, 50);
      if (rectMatchesPrev && !animating && !recentlyMutated && !res.rerenderSurvived) {
        needStabilityWait = false;
      }
    }

    let waitedMs = 0;
    let rFinal = r1;
    if (needStabilityWait) {
      const t0 = performance.now();
      await new Promise((r) => setTimeout(r, stabilityMs));
      waitedMs = performance.now() - t0;
      if (!isConnected(el)) return { ok: false, reason: "node_detached", detail: "detached during stability" };
      if (isDisabled(el)) return { ok: false, reason: "target_disabled", detail: "disabled during stability" };
      if (!isVisible(el)) return { ok: false, reason: "target_invisible", detail: "invisible during stability" };
      const r2 = rectOf(el);
      const stable =
        r2.width > 0 &&
        r2.height > 0 &&
        Math.abs(r1.x - r2.x) <= 1 &&
        Math.abs(r1.y - r2.y) <= 1 &&
        Math.abs(r1.width - r2.width) <= 1 &&
        Math.abs(r1.height - r2.height) <= 1;
      if (!stable) {
        return { ok: false, reason: "target_unstable", detail: "rect moved during stability sample" };
      }
      rFinal = r2;
    }

    const hit = checkHit(el, rFinal);
    if (!hit.ok) return hit;

    // Cache verified stationary rect for subsequent clicks on same ref/element.
    globalThis.__p19Rects.set(el, rFinal);
    if (res.refEntry) res.refEntry.rect = rFinal;

    installActionObs(el, target);
    const tag = tagOf(el).toLowerCase();
    const type = tag === "input" ? (el.getAttribute("type") || "text").toLowerCase() : "";
    const role = (el.getAttribute("role") || (type === "checkbox" || type === "radio" ? type : "")).toLowerCase();
    const isCheckboxLike = role === "checkbox" || role === "radio" || role === "switch";
    const isEditable = tag === "textarea" || tag === "select" || (tag === "input" && !["button", "submit", "reset", "checkbox", "radio"].includes(type));

    return {
      ok: true,
      cx: rFinal.cx,
      cy: rFinal.cy,
      width: rFinal.width,
      height: rFinal.height,
      waitedMs,
      rerenderSurvived: res.rerenderSurvived,
      pre: {
        url: location.href,
        activeElementDesc: activeDesc(),
        targetTag: tag,
        targetType: type,
        targetIsCheckboxLike: isCheckboxLike,
        targetEditable: isEditable,
        targetValue: "value" in el ? String(el.value ?? "") : "",
        targetChecked: "checked" in el ? Boolean(el.checked) : false,
        domDigest: domDigest(),
      },
    };
  };

  // Exact Belljar WAIT_QUIET + SETTLE_OP for Arm A (fixed_waits).
  globalThis.__p19SettleFixed = async (args) => {
    const { windowMs, quietMs, maxMs } = args;
    const obsState = globalThis.__p19ActionObs || null;
    if (maxMs > 0 && typeof MutationObserver !== "undefined") {
      await new Promise((resolve) => {
        const start = Date.now();
        const countNodes = () => Math.max(1, document.querySelectorAll("*").length);
        let totalNodes = countNodes();
        let countedAt = start;
        const recent = [];
        let done = false;
        let quietTimer = null;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(quietTimer);
          clearTimeout(hardTimer);
          if (obsState && obsState.onMut === onMut) obsState.onMut = null;
          resolve(Date.now() - start);
        };
        const arm = () => {
          clearTimeout(quietTimer);
          const left = maxMs - (Date.now() - start);
          if (left <= 0) finish();
          else quietTimer = setTimeout(finish, Math.min(quietMs, left));
        };
        const onMut = (delta) => {
          if (done) return;
          const now = Date.now();
          recent.push([now, delta]);
          while (recent.length > 0 && now - recent[0][0] >= windowMs) recent.shift();
          if (now - countedAt >= windowMs) {
            totalNodes = countNodes();
            countedAt = now;
          }
          let burst = 0;
          for (const e of recent) burst += e[1];
          if (burst > totalNodes * 0.01) arm();
        };
        const hardTimer = setTimeout(finish, maxMs);
        if (obsState) obsState.onMut = onMut;
        arm();
      });
    }
    return globalThis.__p19ReadPostState();
  };

  globalThis.__p19ReadPostState = (textNeedle) => {
    const obsState = globalThis.__p19ActionObs || null;
    let totalMutations = 0;
    let targetConnected = false;
    let targetValue;
    let targetChecked;
    if (obsState) {
      totalMutations = obsState.totalMutations || 0;
      const el = obsState.targetEl;
      if (el) {
        targetConnected = isConnected(el);
        if (targetConnected) {
          const tag = tagOf(el).toLowerCase();
          if (tag === "input" || tag === "textarea" || tag === "select") {
            targetValue = String(el.value ?? "");
          }
          const type = tag === "input" ? (el.getAttribute("type") || "text").toLowerCase() : "";
          const role = (el.getAttribute("role") || (type === "checkbox" || type === "radio" ? type : "")).toLowerCase();
          if (role === "checkbox" || role === "radio" || role === "switch") {
            targetChecked = Boolean(el.checked);
          }
        }
      }
    }
    const bodyText = document.body ? document.body.innerText || "" : "";
    return {
      url: location.href,
      title: document.title || "",
      readyState: document.readyState || "",
      activeElementDesc: activeDesc(),
      targetConnected,
      targetValue,
      targetChecked,
      totalMutations,
      domDigest: domDigest(),
      observerPresent: Boolean(obsState),
      hasText: textNeedle ? bodyText.includes(textNeedle) : true,
    };
  };

  globalThis.__p19DisconnectObs = () => {
    try {
      if (globalThis.__p19ActionObs?.observer) globalThis.__p19ActionObs.observer.disconnect();
      globalThis.__p19ActionObs = null;
    } catch {}
  };

  // Event-driven in-page positive predicate waiter (zero polling, resolves on exact mutation).
  globalThis.__p19WaitPredicate = (args) => {
    const { textContains, urlContains, targetStateChange, preChecked, preValue, timeoutMs } = args;
    const obsState = globalThis.__p19ActionObs || null;
    const check = () => {
      const urlOk = !urlContains || location.href.includes(urlContains);
      const bodyText = document.body ? document.body.innerText || "" : "";
      const textOk = !textContains || bodyText.includes(textContains);
      let stateOk = true;
      if (targetStateChange && obsState?.targetEl && isConnected(obsState.targetEl)) {
        const el = obsState.targetEl;
        const checkedFlip = "checked" in el && Boolean(el.checked) !== preChecked;
        const valFlip = "value" in el && String(el.value ?? "") !== preValue;
        stateOk = checkedFlip || valFlip;
      }
      return urlOk && textOk && stateOk;
    };
    if (check()) return Promise.resolve({ matched: true, post: globalThis.__p19ReadPostState(textContains) });
    return new Promise((resolve) => {
      let done = false;
      let timer = null;
      let localObs = null;
      const finish = (matched) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (localObs) localObs.disconnect();
        resolve({ matched, post: globalThis.__p19ReadPostState(textContains) });
      };
      if (typeof MutationObserver !== "undefined" && document.documentElement) {
        localObs = new MutationObserver(() => {
          if (check()) finish(true);
        });
        localObs.observe(document.documentElement, { childList: true, subtree: true, attributes: true, characterData: true });
      }
      timer = setTimeout(() => finish(check()), Math.max(1, timeoutMs));
    });
  };
  return true;
})()`;

interface PreState {
  url: string;
  activeElementDesc: string;
  targetTag: string;
  targetType: string;
  targetIsCheckboxLike: boolean;
  targetEditable: boolean;
  targetValue: string;
  targetChecked: boolean;
  domDigest: string;
}

interface PostState {
  url: string;
  title: string;
  readyState: string;
  activeElementDesc: string;
  targetConnected: boolean;
  targetValue?: string;
  targetChecked?: boolean;
  totalMutations: number;
  domDigest: string;
  observerPresent: boolean;
  hasText: boolean;
}

interface NavTracker {
  navStarted: boolean;
  navCommitted: boolean;
  domContentLoaded: boolean;
  loadFired: boolean;
  navigatedUrl: string;
  documentStatus?: number;
}

export class P19Session {
  readonly cdp: P19CdpClient;
  private pageSessionId = "";
  private mainFrameId = "";
  private isolatedContextId: number | null = null;
  private reqSeq = 0;
  private readonly requests = new Map<string, ObservedNetRequest>();
  private readonly eventWaiters = new Set<() => void>();
  private nav: NavTracker = {
    navStarted: false,
    navCommitted: false,
    domContentLoaded: false,
    loadFired: false,
    navigatedUrl: "",
  };
  private unsubscribers: Array<() => void> = [];

  private constructor(cdp: P19CdpClient) {
    this.cdp = cdp;
  }

  static async create(wsUrl: string): Promise<P19Session> {
    const cdp = await P19CdpClient.connect(wsUrl);
    const session = new P19Session(cdp);
    await session.init();
    return session;
  }

  private wakeWaiters(): void {
    for (const fn of [...this.eventWaiters]) fn();
  }

  private waitForAnyEvent(timeoutMs: number): Promise<void> {
    if (timeoutMs <= 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.eventWaiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      this.eventWaiters.add(done);
    });
  }

  private async init(): Promise<void> {
    const { targetInfos } = (await this.cdp.send("Target.getTargets")) as {
      targetInfos?: Array<{ targetId: string; type: string; url: string }>;
    };
    const pageTarget = targetInfos?.find((t) => t.type === "page");
    let targetId = pageTarget?.targetId;
    if (!targetId) {
      const created = (await this.cdp.send("Target.createTarget", { url: "about:blank" })) as { targetId: string };
      targetId = created.targetId;
    }
    const attached = (await this.cdp.send("Target.attachToTarget", { targetId, flatten: true })) as {
      sessionId: string;
    };
    this.pageSessionId = attached.sessionId;

    await this.cdp.send("Page.enable", {}, this.pageSessionId);
    await this.cdp.send("Network.enable", { maxPostDataSize: 0 }, this.pageSessionId);

    const tree = (await this.cdp.send("Page.getFrameTree", {}, this.pageSessionId)) as {
      frameTree?: { frame?: { id: string } };
    };
    this.mainFrameId = tree.frameTree?.frame?.id ?? "";

    this.unsubscribers.push(
      this.cdp.on("Network.requestWillBeSent", (params, sid) => {
        if (sid !== this.pageSessionId) return;
        const requestId = String(params.requestId ?? "");
        const req = (params.request as { method?: string; url?: string }) ?? {};
        const url = String(req.url ?? "");
        const method = String(req.method ?? "GET").toUpperCase();
        const resourceType = String(params.type ?? "Other");
        const seq = ++this.reqSeq;
        this.requests.set(requestId, {
          requestId,
          seq,
          method,
          url,
          origin: safeOrigin(url),
          resourceType,
          startedAtMs: performance.now(),
          finished: false,
          failed: false,
        });
        this.wakeWaiters();
      }),
      this.cdp.on("Network.responseReceived", (params, sid) => {
        if (sid !== this.pageSessionId) return;
        const requestId = String(params.requestId ?? "");
        const response = (params.response as { status?: number }) ?? {};
        const entry = this.requests.get(requestId);
        if (entry && typeof response.status === "number") {
          entry.status = response.status;
          if (entry.resourceType.toLowerCase() === "document") {
            this.nav.documentStatus = response.status;
          }
          this.wakeWaiters();
        }
      }),
      this.cdp.on("Network.loadingFinished", (params, sid) => {
        if (sid !== this.pageSessionId) return;
        const requestId = String(params.requestId ?? "");
        const entry = this.requests.get(requestId);
        if (entry) {
          entry.finished = true;
          entry.finishedAtMs = performance.now();
          this.wakeWaiters();
        }
      }),
      this.cdp.on("Network.loadingFailed", (params, sid) => {
        if (sid !== this.pageSessionId) return;
        const requestId = String(params.requestId ?? "");
        const entry = this.requests.get(requestId);
        if (entry) {
          entry.failed = true;
          entry.errorText = String(params.errorText ?? "loading_failed");
          entry.canceled = Boolean(params.canceled);
          entry.finishedAtMs = performance.now();
          this.wakeWaiters();
        }
      }),
      this.cdp.on("Page.frameRequestedNavigation", (params, sid) => {
        if (sid !== this.pageSessionId) return;
        if (!params.frameId || params.frameId === this.mainFrameId) {
          this.nav.navStarted = true;
          if (typeof params.url === "string") this.nav.navigatedUrl = params.url;
          this.wakeWaiters();
        }
      }),
      this.cdp.on("Page.frameStartedLoading", (params, sid) => {
        if (sid !== this.pageSessionId) return;
        if (!params.frameId || params.frameId === this.mainFrameId) {
          this.nav.navStarted = true;
          this.wakeWaiters();
        }
      }),
      this.cdp.on("Page.frameNavigated", (params, sid) => {
        if (sid !== this.pageSessionId) return;
        const frame = params.frame as { id?: string; parentId?: string; url?: string } | undefined;
        if (frame && !frame.parentId) {
          this.mainFrameId = frame.id ?? this.mainFrameId;
          this.isolatedContextId = null;
          this.nav.navStarted = true;
          this.nav.navCommitted = true;
          if (typeof frame.url === "string") this.nav.navigatedUrl = frame.url;
          this.wakeWaiters();
        }
      }),
      this.cdp.on("Page.domContentEventFired", (_params, sid) => {
        if (sid !== this.pageSessionId) return;
        this.nav.domContentLoaded = true;
        this.wakeWaiters();
      }),
      this.cdp.on("Page.loadEventFired", (_params, sid) => {
        if (sid !== this.pageSessionId) return;
        this.nav.domContentLoaded = true;
        this.nav.loadFired = true;
        this.wakeWaiters();
      }),
    );
  }

  private async ensureIsolatedContext(): Promise<number> {
    if (this.isolatedContextId !== null) return this.isolatedContextId;
    const res = (await this.cdp.send(
      "Page.createIsolatedWorld",
      { frameId: this.mainFrameId, worldName: "p19_isolated", grantUniveralAccess: true },
      this.pageSessionId,
    )) as { executionContextId: number };
    this.isolatedContextId = res.executionContextId;
    await this.evalIsolated(ISOLATED_HELPER_SOURCE, false);
    return this.isolatedContextId;
  }

  async evalIsolated<T>(expression: string, awaitPromise = true): Promise<T> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const contextId = await this.ensureIsolatedContext();
      try {
        const res = (await this.cdp.send(
          "Runtime.evaluate",
          { expression, contextId, returnByValue: true, awaitPromise },
          this.pageSessionId,
        )) as {
          result?: { value?: T };
          exceptionDetails?: { text?: string; exception?: { description?: string } };
        };
        if (res.exceptionDetails) {
          const desc = res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? "eval exception";
          throw new Error(desc);
        }
        return res.result?.value as T;
      } catch (err) {
        if (attempt === 0 && isContextDestroyedError(err)) {
          this.isolatedContextId = null;
          continue;
        }
        throw err;
      }
    }
    throw new Error("evalIsolated failed after context refresh");
  }

  async evalMainWorld<T>(expression: string): Promise<T> {
    const res = (await this.cdp.send(
      "Runtime.evaluate",
      { expression, returnByValue: true, awaitPromise: true },
      this.pageSessionId,
    )) as { result?: { value?: T }; exceptionDetails?: { text?: string } };
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.text ?? "main-world eval exception");
    }
    return res.result?.value as T;
  }

  async navigate(url: string, timeoutMs = 15_000): Promise<void> {
    this.resetNavTracker();
    await this.cdp.send("Page.navigate", { url }, this.pageSessionId);
    const deadline = performance.now() + timeoutMs;
    while (!this.nav.loadFired && performance.now() < deadline) {
      await this.waitForAnyEvent(Math.min(100, deadline - performance.now()));
    }
    this.isolatedContextId = null;
    await this.ensureIsolatedContext();
  }

  async snapshot(): Promise<{
    url: string;
    title: string;
    nodes: Array<{ ref: string; id: string; tag: string; text: string }>;
  }> {
    return this.evalIsolated("globalThis.__p19Snapshot()", false);
  }

  private resetNavTracker(): void {
    this.nav = {
      navStarted: false,
      navCommitted: false,
      domContentLoaded: false,
      loadFired: false,
      navigatedUrl: "",
    };
  }

  private requestsSince(markSeq: number, pageOrigin: string, includeTelemetry: boolean): ObservedNetRequest[] {
    const out: ObservedNetRequest[] = [];
    for (const r of this.requests.values()) {
      if (r.seq <= markSeq) continue;
      if (!includeTelemetry && isTelemetry(r, pageOrigin)) continue;
      out.push(r);
    }
    return out;
  }

  private async dispatchMouseClick(cx: number, cy: number): Promise<void> {
    const x = Math.max(1, Math.round(cx));
    const y = Math.max(1, Math.round(cy));
    await this.cdp.send(
      "Input.dispatchMouseEvent",
      { type: "mouseMoved", x, y, buttons: 0, pointerType: "mouse" },
      this.pageSessionId,
    );
    await this.cdp.send(
      "Input.dispatchMouseEvent",
      { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1, force: 0.5, pointerType: "mouse" },
      this.pageSessionId,
    );
    await this.cdp.send(
      "Input.dispatchMouseEvent",
      { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1, force: 0, pointerType: "mouse" },
      this.pageSessionId,
    );
  }

  private async readPostNavState(deadlineMs: number, textNeedle?: string): Promise<PostState> {
    // Wait for DOMContentLoaded (plus brief grace for fast load) when navigating.
    while (!this.nav.domContentLoaded && performance.now() < deadlineMs) {
      await this.waitForAnyEvent(Math.min(25, deadlineMs - performance.now()));
    }
    const probeEnd = Math.min(deadlineMs, performance.now() + 500);
    while (performance.now() <= probeEnd) {
      try {
        this.isolatedContextId = null;
        const post = await this.evalIsolated<PostState>(
          `globalThis.__p19ReadPostState(${JSON.stringify(textNeedle ?? "")})`,
          false,
        );
        if (post.readyState === "complete" || post.readyState === "interactive" || this.nav.domContentLoaded) {
          return post;
        }
      } catch (err) {
        if (!isContextDestroyedError(err)) break;
      }
      await new Promise((r) => setTimeout(r, 10));
    }
    return {
      url: this.nav.navigatedUrl,
      title: "",
      readyState: "",
      activeElementDesc: "",
      targetConnected: false,
      totalMutations: 0,
      domDigest: "",
      observerPresent: false,
      hasText: false,
    };
  }

  async click(spec: ClickSpec, arm: SettleArm): Promise<ClickReceipt> {
    const tOuter0 = performance.now();
    const cdp0 = this.cdp.commandCount;
    const settleMaxMs = spec.settleMaxMs ?? 2000;
    const fixedQuietMs = spec.fixedQuietMs ?? 50;
    const stabilityMs = spec.stabilityMs ?? 32;
    const conservativeNoopWindowMs = spec.conservativeNoopWindowMs ?? 180;

    // 1. Prepare target (resolve, visibility, stability guard, hit test, install observer, pre state).
    const tPrep0 = performance.now();
    const prep = await this.evalIsolated<
      | { ok: true; cx: number; cy: number; width: number; height: number; waitedMs: number; pre: PreState }
      | { ok: false; reason: string; detail: string }
    >(
      `globalThis.__p19PrepareTarget(${JSON.stringify({
        target: spec.target,
        stabilityMs,
        adaptiveStability: arm === "positive_evidence_adaptive",
      })})`,
      true,
    );
    const prepareMs = performance.now() - tPrep0;

    if (!prep.ok) {
      return {
        arm,
        outcome: "refused",
        outerMs: performance.now() - tOuter0,
        prepareMs,
        dispatchMs: 0,
        settleMs: 0,
        cdpCommands: this.cdp.commandCount - cdp0,
        evidence: {
          reason: prep.reason,
          urlChanged: false,
          domMutated: false,
          checkedFlipped: false,
          valueChanged: false,
          navCommitted: false,
          inFlightCount: 0,
          stabilityWaitedMs: 0,
        },
      };
    }

    if (spec.beforeDispatch) {
      await spec.beforeDispatch();
    }

    // Pin observation window right before dispatch.
    const markSeq = this.reqSeq;
    const preOrigin = safeOrigin(prep.pre.url);
    this.resetNavTracker();

    // 2. Dispatch real CDP mouse events.
    const tDisp0 = performance.now();
    await this.dispatchMouseClick(prep.cx, prep.cy);
    const dispatchMs = performance.now() - tDisp0;

    // 3. Settle & classify outcome according to arm.
    const tSettle0 = performance.now();
    const res =
      arm === "fixed_waits"
        ? await this.settleFixedWaits(prep.pre, preOrigin, markSeq, prep.waitedMs, fixedQuietMs, settleMaxMs, spec.expect)
        : await this.settlePositiveEvidence(
            prep.pre,
            preOrigin,
            markSeq,
            prep.waitedMs,
            settleMaxMs,
            conservativeNoopWindowMs,
            spec.expect,
          );
    const settleMs = performance.now() - tSettle0;

    // Clean up action observer (ignore if page navigated away).
    await this.evalIsolated("globalThis.__p19DisconnectObs()", false).catch(() => {});

    return {
      arm,
      outcome: res.outcome,
      outerMs: performance.now() - tOuter0,
      prepareMs,
      dispatchMs,
      settleMs,
      cdpCommands: this.cdp.commandCount - cdp0,
      evidence: res.evidence,
    };
  }

  /**
   * Arm A: Faithful replica of Belljar's current fixed-wait settle & effects.ts classification.
   * Waits for pending network idle (windowMs=50) -> runs WAIT_QUIET (50ms or 100ms) ->
   * evaluates Belljar's buildEvidenceAndEffect + optional expect polling (25ms cadence).
   */
  private async settleFixedWaits(
    pre: PreState,
    preOrigin: string,
    markSeq: number,
    stabilityWaitedMs: number,
    windowMs: number,
    maxMs: number,
    expect?: ClickExpectation,
  ): Promise<{ outcome: ActionOutcome; evidence: ClickEvidence }> {
    const deadline = performance.now() + maxMs;

    const pendingSameOrigin = () =>
      this.requestsSince(markSeq, preOrigin, false).filter((r) => !r.finished && !r.failed && r.origin === preOrigin);

    // Step 1: If requests are already in flight, wait for network idle (windowMs quiet after last completion).
    if (!this.nav.navCommitted && pendingSameOrigin().length > 0) {
      while (performance.now() < deadline && !this.nav.navCommitted) {
        const pending = pendingSameOrigin();
        if (pending.length === 0) {
          const completed = this.requestsSince(markSeq, preOrigin, false).filter((r) => r.finishedAtMs !== undefined);
          const lastDone = completed.reduce((acc, r) => Math.max(acc, r.finishedAtMs ?? 0), 0);
          const quietLeft = lastDone + windowMs - performance.now();
          if (quietLeft <= 0) break;
          await this.waitForAnyEvent(Math.min(quietLeft, deadline - performance.now()));
        } else {
          await this.waitForAnyEvent(Math.min(50, deadline - performance.now()));
        }
      }
    }

    // Step 2: Cross-doc navigation or WAIT_QUIET fixed timer (50ms if network silent, else 100ms).
    let post: PostState;
    if (this.nav.navCommitted) {
      post = await this.readPostNavState(deadline, expect?.textContains);
    } else {
      const remaining = Math.max(10, deadline - performance.now());
      const inFlightNow = this.requestsSince(markSeq, preOrigin, false).filter((r) => !r.finished && !r.failed).length;
      const quietMs = windowMs * (inFlightNow === 0 ? 1 : 2);
      try {
        post = await this.evalIsolated<PostState>(
          `globalThis.__p19SettleFixed(${JSON.stringify({ windowMs, quietMs, maxMs: Math.min(remaining, maxMs) })})`,
          true,
        );
      } catch (err) {
        if (this.nav.navCommitted || isContextDestroyedError(err)) {
          post = await this.readPostNavState(deadline, expect?.textContains);
        } else {
          post = {
            url: "",
            title: "",
            readyState: "",
            activeElementDesc: "",
            targetConnected: false,
            totalMutations: 0,
            domDigest: "",
            observerPresent: false,
            hasText: false,
          };
        }
      }
    }

    // Step 2b: Belljar settle.ts:357-376 post-WAIT_QUIET re-check for requests started after dispatch.
    if (!this.nav.navCommitted && pendingSameOrigin().length > 0 && performance.now() < deadline) {
      while (performance.now() < deadline && !this.nav.navCommitted) {
        const pending = pendingSameOrigin();
        if (pending.length === 0) {
          const completed = this.requestsSince(markSeq, preOrigin, false).filter((r) => r.finishedAtMs !== undefined);
          const lastDone = completed.reduce((acc, r) => Math.max(acc, r.finishedAtMs ?? 0), 0);
          const quietLeft = lastDone + windowMs - performance.now();
          if (quietLeft <= 0) break;
          await this.waitForAnyEvent(Math.min(quietLeft, deadline - performance.now()));
        } else {
          await this.waitForAnyEvent(Math.min(50, deadline - performance.now()));
        }
      }
      if (this.nav.navCommitted) {
        post = await this.readPostNavState(deadline, expect?.textContains);
      }
    }

    // Step 3: Exact Belljar effects.ts classification.
    const observed = this.requestsSince(markSeq, preOrigin, false);
    const inFlight = observed.filter((r) => !r.finished && !r.failed);
    const urlChanged = Boolean(post.url && pre.url && post.url !== pre.url);
    const networkActivity =
      observed.some((r) => r.resourceType.toLowerCase() === "document" || isApiResource(r)) || inFlight.length > 0;
    const domMutated =
      post.totalMutations > 0 ||
      (Boolean(post.domDigest) && Boolean(pre.domDigest) && post.domDigest !== pre.domDigest) ||
      (!post.observerPresent && (urlChanged || networkActivity));
    const focusChanged = Boolean(post.activeElementDesc && post.activeElementDesc !== pre.activeElementDesc);
    const checkedFlipped =
      pre.targetIsCheckboxLike && post.targetChecked !== undefined && post.targetChecked !== pre.targetChecked;
    const valueChanged = post.targetValue !== undefined && post.targetValue !== pre.targetValue;

    let outcome: ActionOutcome =
      urlChanged || domMutated || networkActivity || checkedFlipped || valueChanged || (focusChanged && pre.targetEditable)
        ? "confirmed"
        : "suspected_noop";
    let reason = outcome === "confirmed" ? "belljar_heuristic_confirmed" : "no_observable_state_change";
    let matchedRequest: ClickEvidence["matchedRequest"];
    let serverRejected: ClickEvidence["serverRejected"];

    if (expect) {
      // Exact Belljar awaitExpectation (25ms polling after settle).
      for (;;) {
        const allObs = this.requestsSince(markSeq, preOrigin, true);
        let reqOk = true;
        let rej: ClickEvidence["serverRejected"];
        if (expect.request) {
          reqOk = false;
          for (const r of allObs) {
            const m = requestMatches(expect.request, r);
            if (m.statusMatch && r.status !== undefined) {
              reqOk = true;
              matchedRequest = { method: r.method, url: r.url, status: r.status };
              break;
            }
            if (m.shapeMatch && r.status !== undefined && r.status >= 400) {
              rej = { method: r.method, url: r.url, status: r.status };
            }
          }
          if (!reqOk && rej) {
            outcome = "suspected_noop";
            reason = "server_rejected";
            serverRejected = rej;
            break;
          }
        }
        const pageState =
          expect.urlContains || expect.textContains
            ? await this.evalIsolated<{ url: string; hasText: boolean }>(
                `(() => ({ url: location.href, hasText: ${
                  expect.textContains
                    ? `(document.body ? document.body.innerText || "" : "").includes(${JSON.stringify(expect.textContains)})`
                    : "true"
                } }))()`,
                false,
              ).catch(() => ({ url: this.nav.navigatedUrl, hasText: false }))
            : { url: post.url, hasText: true };
        const urlOk = !expect.urlContains || pageState.url.includes(expect.urlContains);
        const textOk = !expect.textContains || pageState.hasText;
        const stateOk = !expect.targetStateChange || checkedFlipped || valueChanged;
        if (reqOk && urlOk && textOk && stateOk) {
          outcome = "confirmed";
          reason = "expect_matched";
          break;
        }
        if (performance.now() >= deadline) {
          outcome = "suspected_noop";
          reason = "expect_unmet";
          break;
        }
        await new Promise((r) => setTimeout(r, Math.min(25, Math.max(1, deadline - performance.now()))));
      }
    } else {
      const rej = observed.find((r) => isApiResource(r) && r.origin === preOrigin && r.status !== undefined && r.status >= 400);
      if (rej && rej.status !== undefined) {
        serverRejected = { method: rej.method, url: rej.url, status: rej.status };
        if (outcome === "confirmed") {
          outcome = "suspected_noop";
          reason = "server_rejected";
        }
      }
    }

    return {
      outcome,
      evidence: {
        reason,
        urlChanged,
        domMutated,
        checkedFlipped,
        valueChanged,
        navCommitted: this.nav.navCommitted,
        ...(matchedRequest ? { matchedRequest } : {}),
        ...(serverRejected ? { serverRejected } : {}),
        inFlightCount: inFlight.length,
        stabilityWaitedMs,
      },
    };
  }

  /**
   * Arm B & B2: Verified positive destination evidence + conservative uncertain outcome.
   * Zero fixed post-click quiet wait: resolves the instant positive destination evidence is
   * verified (matched expect, 2xx destination API completion, committed navigation, or
   * verified target control state transition with no pending/failed requests).
   * Lost replies (TCP reset / network failure / in-flight timeout) ALWAYS return `uncertain`
   * and NEVER falsely confirm or auto-retry. Ambient/reverted DOM mutations NEVER confirm.
   */
  private async settlePositiveEvidence(
    pre: PreState,
    preOrigin: string,
    markSeq: number,
    stabilityWaitedMs: number,
    maxMs: number,
    conservativeNoopWindowMs: number,
    expect?: ClickExpectation,
  ): Promise<{ outcome: ActionOutcome; evidence: ClickEvidence }> {
    const t0 = performance.now();
    const deadline = t0 + maxMs;
    const noopDeadline = Math.min(deadline, t0 + conservativeNoopWindowMs);

    const inspectNetwork = () => {
      const all = this.requestsSince(markSeq, preOrigin, Boolean(expect?.request));
      const relevant = all.filter((r) => isApiResource(r) || r.resourceType.toLowerCase() === "document");
      const sameOriginApi = all.filter((r) => isApiResource(r) && r.origin === preOrigin);
      const inFlight = relevant.filter((r) => !r.finished && !r.failed);
      const failed = relevant.filter((r) => r.failed && !r.canceled);
      const rejected = sameOriginApi.find((r) => r.status !== undefined && r.status >= 400);
      const okApi = sameOriginApi.find((r) => r.finished && !r.failed && r.status !== undefined && r.status >= 200 && r.status < 300);
      return { all, relevant, sameOriginApi, inFlight, failed, rejected, okApi };
    };

    // Fast path for explicit expectations: wait event-driven until ALL clauses match, or failure/timeout.
    if (expect) {
      let matchedReq: ClickEvidence["matchedRequest"];
      while (performance.now() < deadline) {
        const net = inspectNetwork();

        // Check explicit request expectation first.
        let reqSatisfied = true;
        if (expect.request) {
          reqSatisfied = false;
          for (const r of net.all) {
            const m = requestMatches(expect.request, r);
            if (!m.shapeMatch) continue;
            if (r.failed && !r.canceled) {
              return {
                outcome: "uncertain",
                evidence: {
                  reason: "lost_reply",
                  urlChanged: false,
                  domMutated: false,
                  checkedFlipped: false,
                  valueChanged: false,
                  navCommitted: this.nav.navCommitted,
                  lostRequests: [{ method: r.method, url: r.url, errorText: r.errorText ?? "loading_failed" }],
                  inFlightCount: net.inFlight.length,
                  stabilityWaitedMs,
                },
              };
            }
            if (r.status !== undefined && r.status >= 400 && !m.statusMatch) {
              return {
                outcome: "suspected_noop",
                evidence: {
                  reason: "server_rejected",
                  urlChanged: false,
                  domMutated: false,
                  checkedFlipped: false,
                  valueChanged: false,
                  navCommitted: this.nav.navCommitted,
                  serverRejected: { method: r.method, url: r.url, status: r.status },
                  inFlightCount: net.inFlight.length,
                  stabilityWaitedMs,
                },
              };
            }
            if (r.finished && !r.failed && m.statusMatch && r.status !== undefined) {
              reqSatisfied = true;
              matchedReq = { method: r.method, url: r.url, status: r.status };
              break;
            }
          }
        } else if (net.failed.length > 0 && !this.nav.navCommitted) {
          return {
            outcome: "uncertain",
            evidence: {
              reason: "lost_reply",
              urlChanged: false,
              domMutated: false,
              checkedFlipped: false,
              valueChanged: false,
              navCommitted: false,
              lostRequests: net.failed.map((r) => ({ method: r.method, url: r.url, errorText: r.errorText ?? "failed" })),
              inFlightCount: net.inFlight.length,
              stabilityWaitedMs,
            },
          };
        }

        // If a cross-document navigation is expected or started, wait for commit + DCL.
        if (this.nav.navCommitted && !this.nav.domContentLoaded) {
          await this.waitForAnyEvent(Math.min(25, deadline - performance.now()));
          continue;
        }

        if (reqSatisfied) {
          const needsDomCheck = Boolean(expect.textContains || expect.urlContains || expect.targetStateChange);
          if (!needsDomCheck && (!expect.navigation || (this.nav.navCommitted && this.nav.domContentLoaded))) {
            // Destination HTTP/nav proof already complete! Zero extra wait.
            return {
              outcome: "confirmed",
              evidence: {
                reason: "expect_matched",
                urlChanged: this.nav.navCommitted && this.nav.navigatedUrl !== pre.url,
                domMutated: false,
                checkedFlipped: false,
                valueChanged: false,
                navCommitted: this.nav.navCommitted,
                ...(matchedReq ? { matchedRequest: matchedReq } : {}),
                inFlightCount: net.inFlight.length,
                stabilityWaitedMs,
              },
            };
          }

          // Check URL / DOM predicate immediately (event-driven MutationObserver if only DOM pending).
          const urlAlreadyMatches = !expect.urlContains || (this.nav.navCommitted && this.nav.navigatedUrl.includes(expect.urlContains));
          if (expect.urlContains && !urlAlreadyMatches && !this.nav.navCommitted) {
            // Wait for navigation event rather than busy-polling DOM while waiting for delayed nav!
            await this.waitForAnyEvent(Math.min(40, deadline - performance.now()));
            continue;
          }

          if (this.nav.navCommitted) {
            const post = await this.readPostNavState(deadline, expect.textContains);
            const urlOk = !expect.urlContains || post.url.includes(expect.urlContains);
            const textOk = !expect.textContains || post.hasText;
            if (urlOk && textOk) {
              return {
                outcome: "confirmed",
                evidence: {
                  reason: "expect_matched",
                  urlChanged: post.url !== pre.url,
                  domMutated: post.url !== pre.url,
                  checkedFlipped: false,
                  valueChanged: false,
                  navCommitted: true,
                  ...(matchedReq ? { matchedRequest: matchedReq } : {}),
                  inFlightCount: net.inFlight.length,
                  stabilityWaitedMs,
                },
              };
            }
          } else {
            const predTimeout = Math.min(250, Math.max(10, deadline - performance.now()));
            const waitRes = await this.evalIsolated<{ matched: boolean; post: PostState }>(
              `globalThis.__p19WaitPredicate(${JSON.stringify({
                textContains: expect.textContains ?? "",
                urlContains: expect.urlContains ?? "",
                targetStateChange: Boolean(expect.targetStateChange),
                preChecked: pre.targetChecked,
                preValue: pre.targetValue,
                timeoutMs: predTimeout,
              })})`,
              true,
            ).catch(() => null);
            if (waitRes?.matched) {
              const checkedFlipped =
                pre.targetIsCheckboxLike &&
                waitRes.post.targetChecked !== undefined &&
                waitRes.post.targetChecked !== pre.targetChecked;
              const valueChanged = waitRes.post.targetValue !== undefined && waitRes.post.targetValue !== pre.targetValue;
              return {
                outcome: "confirmed",
                evidence: {
                  reason: "expect_matched",
                  urlChanged: waitRes.post.url !== pre.url,
                  domMutated: waitRes.post.totalMutations > 0,
                  checkedFlipped,
                  valueChanged,
                  navCommitted: this.nav.navCommitted,
                  ...(matchedReq ? { matchedRequest: matchedReq } : {}),
                  inFlightCount: inspectNetwork().inFlight.length,
                  stabilityWaitedMs,
                },
              };
            }
          }
        }

        await this.waitForAnyEvent(Math.min(30, deadline - performance.now()));
      }

      // Deadline reached with expect unmet: if any request was still in-flight or failed -> conservative uncertain!
      const finalNet = inspectNetwork();
      if (finalNet.failed.length > 0 || finalNet.inFlight.length > 0) {
        return {
          outcome: "uncertain",
          evidence: {
            reason: finalNet.failed.length > 0 ? "lost_reply" : "in_flight_timeout",
            urlChanged: false,
            domMutated: false,
            checkedFlipped: false,
            valueChanged: false,
            navCommitted: this.nav.navCommitted,
            ...(finalNet.failed.length > 0
              ? {
                  lostRequests: finalNet.failed.map((r) => ({
                    method: r.method,
                    url: r.url,
                    errorText: r.errorText ?? "failed",
                  })),
                }
              : {}),
            inFlightCount: finalNet.inFlight.length,
            stabilityWaitedMs,
          },
        };
      }
      return {
        outcome: "suspected_noop",
        evidence: {
          reason: "expect_unmet",
          urlChanged: false,
          domMutated: false,
          checkedFlipped: false,
          valueChanged: false,
          navCommitted: this.nav.navCommitted,
          inFlightCount: 0,
          stabilityWaitedMs,
        },
      };
    }

    // Unannotated typed click (exact B3 call shape without `expect`):
    // Positive evidence = (1) same-origin API 2xx completion with 0 pending/failed/rejected, OR
    // (2) committed cross-doc navigation (non-error), OR (3) direct target state flip (checkbox/radio/value) with 0 pending/failed.
    // Ambient DOM mutations or unverified spinners NEVER confirm.
    let checkedDirectControl = false;
    while (performance.now() < deadline) {
      const net = inspectNetwork();

      // 1. Any failed destination request -> immediate conservative uncertain (lost reply).
      if (net.failed.length > 0 && !this.nav.navCommitted) {
        return {
          outcome: "uncertain",
          evidence: {
            reason: "lost_reply",
            urlChanged: false,
            domMutated: false,
            checkedFlipped: false,
            valueChanged: false,
            navCommitted: false,
            lostRequests: net.failed.map((r) => ({ method: r.method, url: r.url, errorText: r.errorText ?? "failed" })),
            inFlightCount: net.inFlight.length,
            stabilityWaitedMs,
          },
        };
      }

      // 2. Any server rejection (4xx/5xx) -> immediate suspected_noop (never confirm on spinner).
      if (net.rejected && net.rejected.status !== undefined) {
        return {
          outcome: "suspected_noop",
          evidence: {
            reason: "server_rejected",
            urlChanged: false,
            domMutated: false,
            checkedFlipped: false,
            valueChanged: false,
            navCommitted: false,
            serverRejected: { method: net.rejected.method, url: net.rejected.url, status: net.rejected.status },
            inFlightCount: net.inFlight.length,
            stabilityWaitedMs,
          },
        };
      }

      // 3. Cross-document navigation committed.
      if (this.nav.navCommitted) {
        const post = await this.readPostNavState(deadline);
        const docStatus = this.nav.documentStatus;
        if (docStatus !== undefined && docStatus >= 400) {
          return {
            outcome: "suspected_noop",
            evidence: {
              reason: "nav_server_rejected",
              urlChanged: post.url !== pre.url,
              domMutated: true,
              checkedFlipped: false,
              valueChanged: false,
              navCommitted: true,
              inFlightCount: net.inFlight.length,
              stabilityWaitedMs,
            },
          };
        }
        return {
          outcome: "confirmed",
          evidence: {
            reason: "nav_committed",
            urlChanged: post.url !== pre.url,
            domMutated: true,
            checkedFlipped: false,
            valueChanged: false,
            navCommitted: true,
            inFlightCount: net.inFlight.length,
            stabilityWaitedMs,
          },
        };
      }

      // 4. Positive destination HTTP 2xx completed cleanly with zero remaining in-flight API calls.
      if (net.okApi && net.okApi.status !== undefined && net.inFlight.length === 0 && !this.nav.navStarted) {
        return {
          outcome: "confirmed",
          evidence: {
            reason: "api_2xx_confirmed",
            urlChanged: false,
            domMutated: true,
            checkedFlipped: false,
            valueChanged: false,
            navCommitted: false,
            matchedRequest: { method: net.okApi.method, url: net.okApi.url, status: net.okApi.status },
            inFlightCount: 0,
            stabilityWaitedMs,
          },
        };
      }

      // 5. Direct local control transition (checkbox/radio/switch) when no network/nav is pending.
      if (!checkedDirectControl && pre.targetIsCheckboxLike && net.inFlight.length === 0 && !this.nav.navStarted) {
        checkedDirectControl = true;
        const post = await this.evalIsolated<PostState>("globalThis.__p19ReadPostState('')", false).catch(() => null);
        const recheckNet = inspectNetwork();
        if (
          post &&
          recheckNet.inFlight.length === 0 &&
          recheckNet.failed.length === 0 &&
          !recheckNet.rejected &&
          post.targetChecked !== undefined &&
          post.targetChecked !== pre.targetChecked
        ) {
          return {
            outcome: "confirmed",
            evidence: {
              reason: "target_state_flipped",
              urlChanged: false,
              domMutated: post.totalMutations > 0,
              checkedFlipped: true,
              valueChanged: false,
              navCommitted: false,
              inFlightCount: 0,
              stabilityWaitedMs,
            },
          };
        }
      }

      // 6. If nothing has started (no in-flight request, no nav started) and conservative observation window expired:
      // stop conservatively as suspected_noop (0 false confirmations even if ambient ticker/spinner mutated DOM).
      const hasActiveWork = net.inFlight.length > 0 || this.nav.navStarted;
      if (!hasActiveWork && performance.now() >= noopDeadline) {
        const post = await this.evalIsolated<PostState>("globalThis.__p19ReadPostState('')", false).catch(() => null);
        return {
          outcome: "suspected_noop",
          evidence: {
            reason: "no_positive_destination_evidence",
            urlChanged: Boolean(post && post.url !== pre.url),
            domMutated: Boolean(post && post.totalMutations > 0),
            checkedFlipped: false,
            valueChanged: false,
            navCommitted: false,
            inFlightCount: 0,
            stabilityWaitedMs,
          },
        };
      }

      const nextBound = hasActiveWork ? deadline : noopDeadline;
      await this.waitForAnyEvent(Math.min(25, Math.max(1, nextBound - performance.now())));
    }

    // Hard deadline reached while work was still in flight -> conservative uncertain!
    const endNet = inspectNetwork();
    return {
      outcome: endNet.inFlight.length > 0 || endNet.failed.length > 0 ? "uncertain" : "suspected_noop",
      evidence: {
        reason:
          endNet.failed.length > 0
            ? "lost_reply"
            : endNet.inFlight.length > 0
              ? "in_flight_timeout"
              : "settle_timeout_no_evidence",
        urlChanged: false,
        domMutated: false,
        checkedFlipped: false,
        valueChanged: false,
        navCommitted: this.nav.navCommitted,
        inFlightCount: endNet.inFlight.length,
        stabilityWaitedMs,
      },
    };
  }

  close(): void {
    for (const off of this.unsubscribers) off();
    this.unsubscribers = [];
    this.cdp.close();
  }
}
