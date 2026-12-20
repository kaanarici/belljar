// SPDX-License-Identifier: Apache-2.0
// P10: Session Owner (Arm A/B host arbiter vs Arm C pinned extension with turn barrier)
// plus replaceable Control Plane process.

import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Server, ServerWebSocket } from "bun";

export type ArmKind = "host_arbiter" | "extension_barrier";
export type CdpMode = "quiet" | "compat";
export type PrincipalKind = "driver" | "sdk" | "human" | "observer";

export interface ControllerLease {
  principal: string;
  kind: Exclude<PrincipalKind, "observer">;
  epoch: number;
  acquiredAt: number;
}

export interface WireRecord {
  ts: number;
  method: string;
  targetType: "browser" | "page" | "service_worker" | "other";
  principal: string;
  sessionId?: string;
  forbiddenInQuiet: boolean;
}

export interface TurnStats {
  arm: ArmKind;
  cdpMode: CdpMode;
  epoch: number;
  paused: boolean;
  stopped: boolean;
  controller: ControllerLease | null;
  totalWritesAllowed: number;
  totalWritesDeniedBusy: number;
  totalWritesDeniedRevoked: number;
  totalWritesDeniedPaused: number;
  totalQuietDenials: number;
  totalObserverReadsAllowed: number;
  totalObserverWritesDenied: number;
  quiesceBarriersRun: number;
  quiesceBarrierMs: number[];
  workerWakes: number;
  stepDeduplications: number;
}

const CHROME_CANDIDATES = [
  process.env.BELLJAR_CHROME_PATH?.trim(),
  process.env.CHROME_EXECUTABLE_PATH?.trim(),
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
].filter((p): p is string => Boolean(p));

export function findChromePath(): string {
  for (const candidate of CHROME_CANDIDATES) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(`No Chrome binary found in: ${CHROME_CANDIDATES.join(", ")}`);
}

// Strict CDP policy sets (aligned with packages/bridge/src/policy.ts)
export const CDP_FORBIDDEN_CODE = -32003;
export const CDP_CONTROLLER_BUSY_CODE = -32004;
export const CDP_CONTROLLER_REVOKED_CODE = -32005;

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
  "Cast",
  "BackgroundService",
  "FedCm",
  "WebAuthn",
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
  "Page.addCompilationCache",
]);

const OBSERVER_READ_ONLY_METHODS = new Set<string>([
  "Browser.getVersion",
  "Target.getTargets",
  "Target.getTargetInfo",
  "Target.getBrowserContexts",
  "Target.setDiscoverTargets",
  "Target.setAutoAttach",
  "Target.attachToTarget",
  "Target.detachFromTarget",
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
  "DOM.getFrameOwner",
  "DOM.resolveNode",
  "Accessibility.getFullAXTree",
  "Accessibility.getPartialAXTree",
  "CSS.getComputedStyleForNode",
  "CSS.getMatchedStylesForNode",
  "Network.getResponseBody",
  "Network.getRequestPostData",
]);

// Safe non-mutating lifecycle/handshake methods allowed without taking the exclusive writer turn.
const SAFE_SHARED_METHODS = new Set<string>([
  ...OBSERVER_READ_ONLY_METHODS,
  "Page.enable",
  "Page.getResourceTree",
  "DOM.enable",
  "CSS.enable",
  "Accessibility.enable",
  "Network.enable",
  "Log.enable",
  "Security.enable",
  "Runtime.enable",
  "Runtime.addBinding",
  "Runtime.runIfWaitingForDebugger",
  "Runtime.releaseObject",
  "Runtime.releaseObjectGroup",
  "Emulation.setFocusEmulationEnabled",
  "Target.setDiscoverTargets",
  "Target.setAutoAttach",
  "Target.attachToTarget",
  "Target.detachFromTarget",
  "Target.activateTarget",
  "Extensions.getExtensions",
  "Audits.enable",
  "Browser.getWindowForTarget",
  "Browser.getWindowBounds",
]);

interface PendingPipeCall {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface TargetInfo {
  targetId: string;
  type: string;
  title: string;
  url: string;
  attached?: boolean;
  browserContextId?: string;
}

interface WsClientData {
  clientId: string;
  principal: string;
  role: "owner" | "observer";
  autoAttach: boolean;
  discoverTargets: boolean;
  ownedSessions: Set<string>;
}

export class ChromePipe {
  readonly proc: ChildProcess;
  readonly pid: number;
  readonly userDataDir: string;
  readonly tmpHome: string;
  private readonly writePipe: NodeJS.WritableStream;
  private readonly readPipe: NodeJS.ReadableStream;
  private buf = Buffer.alloc(0);
  private nextId = 1;
  private readonly pending = new Map<number, PendingPipeCall>();
  private readonly eventListeners = new Set<(msg: { method: string; params?: Record<string, unknown>; sessionId?: string }) => void>();
  readonly wireLog: WireRecord[] = [];
  private closed = false;
  readonly sessionTargetTypes = new Map<string, "page" | "service_worker" | "other">();

  constructor(
    chromePath: string,
    options: { enableExtensions: boolean; cdpMode: CdpMode; allowStagehandExt: boolean },
  ) {
    this.tmpHome = mkdtempSync(join(tmpdir(), "p10-chrome-home-"));
    this.userDataDir = join(this.tmpHome, "profile");
    mkdirSync(this.userDataDir, { recursive: true });

    const args = [
      "--headless=new",
      "--remote-debugging-pipe",
      `--user-data-dir=${this.userDataDir}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-networking",
      "--disable-breakpad",
      "--disable-component-update",
      "--disable-domain-reliability",
      "--disable-sync",
      "--metrics-recording-only",
      "--no-pings",
      "--window-size=1280,720",
      ...(process.platform === "darwin" ? ["--use-mock-keychain"] : []),
      ...(options.enableExtensions ? ["--enable-unsafe-extension-debugging"] : []),
      "about:blank",
    ];

    const cleanEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: this.tmpHome,
      TMPDIR: this.tmpHome,
      LANG: "en_US.UTF-8",
    };

    this.proc = spawn(chromePath, args, {
      env: cleanEnv,
      stdio: ["ignore", "pipe", "pipe", "pipe", "pipe"],
    });
    if (!this.proc.pid) {
      throw new Error("Failed to spawn Chrome");
    }
    this.pid = this.proc.pid;
    this.writePipe = this.proc.stdio[3] as NodeJS.WritableStream;
    this.readPipe = this.proc.stdio[4] as NodeJS.ReadableStream;

    this.readPipe.on("data", (chunk: Buffer) => {
      this.buf = Buffer.concat([this.buf, chunk]);
      let idx: number;
      while ((idx = this.buf.indexOf(0)) !== -1) {
        const raw = this.buf.subarray(0, idx).toString("utf8");
        this.buf = this.buf.subarray(idx + 1);
        if (!raw) continue;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          continue;
        }
        const id = typeof msg.id === "number" ? msg.id : undefined;
        if (id !== undefined) {
          const entry = this.pending.get(id);
          if (entry) {
            this.pending.delete(id);
            clearTimeout(entry.timer);
            if (msg.error && typeof msg.error === "object") {
              const e = msg.error as { code?: number; message?: string };
              const err = new Error(e.message ?? "CDP error") as Error & { cdpCode?: number };
              err.cdpCode = typeof e.code === "number" ? e.code : -32000;
              entry.reject(err);
            } else {
              entry.resolve(msg.result ?? {});
            }
          }
        } else if (typeof msg.method === "string") {
          for (const listener of this.eventListeners) {
            listener({
              method: msg.method,
              params: (msg.params ?? {}) as Record<string, unknown>,
              sessionId: typeof msg.sessionId === "string" ? msg.sessionId : undefined,
            });
          }
        }
      }
    });

    this.proc.on("exit", () => {
      this.closed = true;
      for (const [, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(new Error("Chrome exited"));
      }
      this.pending.clear();
    });
  }

  onEvent(
    fn: (msg: { method: string; params?: Record<string, unknown>; sessionId?: string }) => void,
  ): () => void {
    this.eventListeners.add(fn);
    return () => this.eventListeners.delete(fn);
  }

  send<T = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
    options: {
      sessionId?: string;
      principal?: string;
      cdpMode?: CdpMode;
      allowStagehandExt?: boolean;
      internal?: boolean;
      timeoutMs?: number;
    } = {},
  ): Promise<T> {
    if (this.closed) {
      return Promise.reject(new Error("Chrome pipe closed"));
    }
    const id = this.nextId++;
    const targetType: WireRecord["targetType"] = options.sessionId
      ? (this.sessionTargetTypes.get(options.sessionId) ?? "other")
      : "browser";

    const dotIdx = method.indexOf(".");
    const domain = dotIdx > 0 ? method.slice(0, dotIdx) : "";
    const forbiddenInQuiet =
      !options.internal &&
      ((method === "Runtime.enable" && targetType === "page") ||
        BLOCKED_DOMAINS.has(domain) ||
        BLOCKED_METHODS.has(method) ||
        (domain === "Extensions" && !options.allowStagehandExt));

    this.wireLog.push({
      ts: Date.now(),
      method,
      targetType,
      principal: options.principal ?? "internal",
      ...(options.sessionId ? { sessionId: options.sessionId } : {}),
      forbiddenInQuiet,
    });

    const payload: Record<string, unknown> = { id, method };
    if (params !== undefined) payload.params = params;
    if (options.sessionId) payload.sessionId = options.sessionId;

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout on ${method}`));
      }, options.timeoutMs ?? 15_000);
      this.pending.set(id, {
        resolve: (v) => resolve(v as T),
        reject,
        timer,
      });
      this.writePipe.write(`${JSON.stringify(payload)}\0`);
    });
  }

  async close(): Promise<void> {
    if (!this.closed) {
      this.closed = true;
      try {
        this.proc.kill("SIGKILL");
      } catch {
        // ignore
      }
      await new Promise<void>((resolve) => {
        if (this.proc.exitCode !== null || this.proc.signalCode !== null) {
          resolve();
          return;
        }
        const t = setTimeout(resolve, 2000);
        this.proc.once("exit", () => {
          clearTimeout(t);
          resolve();
        });
      });
    }
    try {
      rmSync(this.tmpHome, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

export interface SessionOwnerOptions {
  arm: ArmKind;
  cdpMode: CdpMode;
  allowStagehandExt: boolean;
  stagehandExtDir?: string;
  belljarExtDir?: string;
  token?: string;
  sessionId?: string;
  port?: number;
}

export class SessionOwner {
  readonly sessionId: string;
  readonly token: string;
  readonly arm: ArmKind;
  readonly cdpMode: CdpMode;
  readonly allowStagehandExt: boolean;
  readonly stagehandExtDir: string;
  readonly belljarExtDir: string;

  private pipe!: ChromePipe;
  private server!: Server<WsClientData>;
  private port = 0;

  private readonly clients = new Map<string, ServerWebSocket<WsClientData>>();
  private readonly sessionToClient = new Map<string, string>();
  private readonly knownTargets = new Map<string, TargetInfo>();

  // Internal pipe sessions owned by SessionOwner (not exposed to external WS clients)
  private primaryPageTargetId = "";
  private primaryPageSessionId = "";
  private isolatedContextId: number | null = null;
  private hostDocGen = 1;
  private hostRefMap = new Map<string, string>(); // ref -> css selector

  // Arm C extension tracking
  private belljarExtId = "";
  private belljarSwTargetId = "";
  private belljarSwSessionId = "";

  // Stagehand extension tracking (when declared)
  private stagehandExtId = "";

  // Turn arbiter state
  private epoch = 1;
  private controller: ControllerLease | null = null;
  private transitionInProgress = false;
  private paused = false;
  private stopped = false;
  private revokedPrincipals = new Map<string, number>(); // principal -> revoked at epoch
  private turnLockPromise: Promise<void> = Promise.resolve();
  private readonly stepJournal = new Map<string, { state: "dispatched" | "committed"; result?: unknown }>();

  // Counters
  private totalWritesAllowed = 0;
  private totalWritesDeniedBusy = 0;
  private totalWritesDeniedRevoked = 0;
  private totalWritesDeniedPaused = 0;
  private totalQuietDenials = 0;
  private totalObserverReadsAllowed = 0;
  private totalObserverWritesDenied = 0;
  private quiesceBarriersRun = 0;
  private quiesceBarrierMs: number[] = [];
  private workerWakes = 0;
  private stepDeduplications = 0;
  private extTurnActive = false;

  constructor(options: SessionOwnerOptions) {
    this.sessionId = options.sessionId ?? `s_${randomUUID().slice(0, 8)}`;
    this.token = options.token ?? `tok_${randomUUID().replace(/-/g, "")}`;
    this.arm = options.arm;
    this.cdpMode = options.cdpMode;
    this.allowStagehandExt = options.allowStagehandExt;
    this.stagehandExtDir =
      options.stagehandExtDir ??
      resolve(import.meta.dir, "node_modules/@browserbasehq/stagehand/dist/extension");
    this.belljarExtDir = options.belljarExtDir ?? resolve(import.meta.dir, "ext");
    this.port = options.port ?? 0;
  }

  get httpOrigin(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  get cdpWsUrl(): string {
    return `ws://127.0.0.1:${this.port}/cdp`;
  }

  get chromePid(): number {
    return this.pipe.pid;
  }

  async start(): Promise<void> {
    const chromePath = findChromePath();
    const enableExtensions = this.arm === "extension_barrier" || this.allowStagehandExt;
    this.pipe = new ChromePipe(chromePath, {
      enableExtensions,
      cdpMode: this.cdpMode,
      allowStagehandExt: this.allowStagehandExt,
    });

    this.pipe.onEvent((ev) => this.handleChromeEvent(ev));

    // Wait for Chrome CDP pipe readiness
    await this.pipe.send("Browser.getVersion", {}, { internal: true });
    await this.pipe.send("Target.setDiscoverTargets", { discover: true }, { internal: true });

    const { targetInfos } = await this.pipe.send<{ targetInfos: TargetInfo[] }>(
      "Target.getTargets",
      {},
      { internal: true },
    );
    for (const t of targetInfos) {
      this.knownTargets.set(t.targetId, t);
    }

    const pageTarget = targetInfos.find((t) => t.type === "page");
    if (!pageTarget) {
      const created = await this.pipe.send<{ targetId: string }>(
        "Target.createTarget",
        { url: "about:blank" },
        { internal: true },
      );
      this.primaryPageTargetId = created.targetId;
    } else {
      this.primaryPageTargetId = pageTarget.targetId;
    }

    const attached = await this.pipe.send<{ sessionId: string }>(
      "Target.attachToTarget",
      { targetId: this.primaryPageTargetId, flatten: true },
      { internal: true },
    );
    this.primaryPageSessionId = attached.sessionId;
    this.pipe.sessionTargetTypes.set(this.primaryPageSessionId, "page");
    await this.pipe.send("Page.enable", {}, { sessionId: this.primaryPageSessionId, internal: true });

    // Arm C: load our pinned Belljar Resident Executor extension via Extensions.loadUnpacked
    if (this.arm === "extension_barrier") {
      const loaded = await this.pipe.send<{ id: string }>(
        "Extensions.loadUnpacked",
        { path: this.belljarExtDir },
        { internal: true },
      );
      this.belljarExtId = loaded.id;
      await this.ensureBelljarWorkerAttached();
    }

    // Start HTTP + WS server
    this.server = Bun.serve<WsClientData>({
      hostname: "127.0.0.1",
      port: this.port,
      fetch: (req, server) => this.handleHttp(req, server),
      websocket: {
        open: (ws) => this.handleWsOpen(ws),
        message: (ws, msg) => {
          const text = typeof msg === "string" ? msg : Buffer.from(msg).toString("utf8");
          void this.handleWsMessage(ws, text);
        },
        close: (ws) => this.handleWsClose(ws),
      },
    });
    this.port = this.server.port ?? this.port;
  }

  private async ensureBelljarWorkerAttached(): Promise<string> {
    if (this.arm !== "extension_barrier") {
      throw new Error("Belljar extension is only loaded in Arm C");
    }
    if (this.belljarSwSessionId) {
      try {
        const res = await this.evalOnBelljarWorker("globalThis.__belljarExt?.ping()");
        if (res && typeof res === "object" && (res as { ok?: boolean }).ok) {
          return this.belljarSwSessionId;
        }
      } catch {
        this.belljarSwSessionId = "";
        this.belljarSwTargetId = "";
      }
    }

    const deadline = Date.now() + 8000;
    let wakeTargetId = "";
    try {
      while (Date.now() < deadline) {
        const { targetInfos } = await this.pipe.send<{ targetInfos: TargetInfo[] }>(
          "Target.getTargets",
          {},
          { internal: true },
        );
        for (const t of targetInfos) this.knownTargets.set(t.targetId, t);
        const sw = targetInfos.find(
          (t) =>
            t.type === "service_worker" &&
            t.url.startsWith(`chrome-extension://${this.belljarExtId}/`) &&
            t.url.includes("service-worker.js"),
        );
        if (sw) {
          const att = await this.pipe.send<{ sessionId: string }>(
            "Target.attachToTarget",
            { targetId: sw.targetId, flatten: true },
            { internal: true },
          );
          this.belljarSwTargetId = sw.targetId;
          this.belljarSwSessionId = att.sessionId;
          this.pipe.sessionTargetTypes.set(this.belljarSwSessionId, "service_worker");
          // Wait for __belljarExt to initialize without calling Runtime.enable!
          for (let i = 0; i < 30; i++) {
            const ping = await this.evalOnBelljarWorker("globalThis.__belljarExt?.ping()").catch(() => null);
            if (ping && typeof ping === "object" && (ping as { ok?: boolean }).ok) {
              return this.belljarSwSessionId;
            }
            await new Promise((r) => setTimeout(r, 40));
          }
          return this.belljarSwSessionId;
        }
        if (!wakeTargetId) {
          this.workerWakes += 1;
          const wake = await this.pipe
            .send<{ targetId: string }>(
              "Target.createTarget",
              { url: `chrome-extension://${this.belljarExtId}/wake.html`, background: true },
              { internal: true },
            )
            .catch(() => null);
          wakeTargetId = wake?.targetId ?? "";
        }
        await new Promise((r) => setTimeout(r, 60));
      }
    } finally {
      if (wakeTargetId) {
        await this.pipe
          .send("Target.closeTarget", { targetId: wakeTargetId }, { internal: true })
          .catch(() => {});
      }
    }
    throw new Error("Timed out attaching to Belljar Resident Executor service worker");
  }

  private async evalOnBelljarWorker<T = unknown>(expression: string, timeoutMs = 6000): Promise<T> {
    const res = await this.pipe.send<{
      result?: { value?: T };
      exceptionDetails?: { text?: string };
    }>(
      "Runtime.evaluate",
      {
        expression,
        awaitPromise: true,
        returnByValue: true,
      },
      { sessionId: this.belljarSwSessionId, internal: true, timeoutMs },
    );
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.text ?? "Extension worker eval exception");
    }
    return res.result?.value as T;
  }

  private async runQuiesceBarrier(reason: string): Promise<number> {
    if (this.arm !== "extension_barrier" || !this.extTurnActive) return 0;
    const t0 = performance.now();
    this.quiesceBarriersRun += 1;
    const fenceEpoch = this.epoch;
    try {
      if (this.belljarSwSessionId) {
        await Promise.race([
          this.evalOnBelljarWorker(`globalThis.__belljarExt?.quiesce(${fenceEpoch})`, 500),
          new Promise((r) => setTimeout(r, 500)),
        ]);
      }
    } catch {
      // Stalled or suspended worker cannot delay host revocation or stop!
    }
    this.extTurnActive = false;
    const ms = performance.now() - t0;
    this.quiesceBarrierMs.push(ms);
    void reason;
    return ms;
  }

  private async invalidateExtensionRefs(): Promise<void> {
    if (this.arm !== "extension_barrier") return;
    try {
      if (this.belljarSwSessionId) {
        await this.evalOnBelljarWorker("globalThis.__belljarExt?.invalidateRefs()", 1000);
      }
    } catch {
      // ignore if SW suspended
    }
  }

  private handleChromeEvent(ev: {
    method: string;
    params?: Record<string, unknown>;
    sessionId?: string;
  }): void {
    if (ev.method === "Target.targetCreated" || ev.method === "Target.targetInfoChanged") {
      const info = ev.params?.targetInfo as TargetInfo | undefined;
      if (info?.targetId) {
        this.knownTargets.set(info.targetId, info);
      }
      if (ev.method === "Target.targetCreated" && info?.targetId) {
        if (info.type === "page") {
          for (const [, ws] of this.clients) {
            if (ws.data.autoAttach) {
              void this.attachTargetForClient(ws, info);
            }
          }
        }
      }
      // Forward target discovery events to clients that subscribed
      const payload = JSON.stringify({ method: ev.method, params: ev.params ?? {} });
      for (const [, ws] of this.clients) {
        if (ws.data.discoverTargets) {
          this.sendWsSafe(ws, payload);
        }
      }
      return;
    }

    if (ev.method === "Target.targetDestroyed") {
      const tid = ev.params?.targetId as string | undefined;
      if (tid) {
        this.knownTargets.delete(tid);
        if (tid === this.belljarSwTargetId) {
          this.belljarSwTargetId = "";
          this.belljarSwSessionId = "";
        }
      }
      const payload = JSON.stringify({ method: ev.method, params: ev.params ?? {} });
      for (const [, ws] of this.clients) {
        if (ws.data.discoverTargets) {
          this.sendWsSafe(ws, payload);
        }
      }
      return;
    }

    if (ev.method === "Page.frameNavigated" && ev.sessionId === this.primaryPageSessionId) {
      this.isolatedContextId = null;
      this.hostDocGen += 1;
      this.hostRefMap.clear();
    }

    // Route session-scoped CDP events strictly to the owning WebSocket client
    if (ev.sessionId) {
      const ownerId = this.sessionToClient.get(ev.sessionId);
      if (!ownerId) return;
      const ws = this.clients.get(ownerId);
      if (!ws) return;
      if (ws.data.role === "observer") {
        if (!ev.method.startsWith("Page.") && !ev.method.startsWith("DOM.") && !ev.method.startsWith("CSS.")) {
          return;
        }
      }
      this.sendWsSafe(
        ws,
        JSON.stringify({ method: ev.method, params: ev.params ?? {}, sessionId: ev.sessionId }),
      );
    }
  }

  private async attachTargetForClient(ws: ServerWebSocket<WsClientData>, info: TargetInfo): Promise<void> {
    try {
      const att = await this.pipe.send<{ sessionId: string }>(
        "Target.attachToTarget",
        { targetId: info.targetId, flatten: true },
        { internal: true },
      );
      const tType =
        info.type === "page"
          ? "page"
          : info.type === "service_worker"
            ? "service_worker"
            : "other";
      this.pipe.sessionTargetTypes.set(att.sessionId, tType);
      ws.data.ownedSessions.add(att.sessionId);
      this.sessionToClient.set(att.sessionId, ws.data.clientId);
      this.sendWsSafe(
        ws,
        JSON.stringify({
          method: "Target.attachedToTarget",
          params: {
            sessionId: att.sessionId,
            targetInfo: info,
            waitingForDebugger: false,
          },
        }),
      );
    } catch {
      // target may have closed concurrently
    }
  }

  private sendWsSafe(ws: ServerWebSocket<WsClientData>, text: string): void {
    try {
      ws.send(text);
    } catch {
      // socket already closed
    }
  }

  private isAuthorized(req: Request, url: URL): boolean {
    const auth = req.headers.get("authorization");
    if (auth === `Bearer ${this.token}`) return true;
    const qTok = url.searchParams.get("token");
    if (qTok === this.token) return true;
    return false;
  }

  private async handleHttp(req: Request, server: Server<WsClientData>): Promise<Response | undefined> {
    const url = new URL(req.url);
    const path = url.pathname;

    if (path === "/health") {
      return Response.json({
        ok: true,
        sessionId: this.sessionId,
        pid: process.pid,
        chromePid: this.chromePid,
        arm: this.arm,
        cdpMode: this.cdpMode,
        stopped: this.stopped,
        paused: this.paused,
      });
    }

    if (!this.isAuthorized(req, url)) {
      return Response.json({ ok: false, code: "unauthorized" }, { status: 401 });
    }

    if (path === "/json/version" || path === "/json/version/") {
      const ver = await this.pipe.send<Record<string, unknown>>("Browser.getVersion", {}, { internal: true });
      const qs = new URLSearchParams();
      if (url.searchParams.has("token")) qs.set("token", url.searchParams.get("token")!);
      if (url.searchParams.has("principal")) qs.set("principal", url.searchParams.get("principal")!);
      if (url.searchParams.has("role")) qs.set("role", url.searchParams.get("role")!);
      const suffix = qs.toString() ? `?${qs.toString()}` : "";
      return Response.json({
        Browser: ver.product ?? "Chrome/159.0.0.0",
        "Protocol-Version": ver.protocolVersion ?? "1.3",
        "User-Agent": ver.userAgent ?? "",
        "V8-Version": ver.jsVersion ?? "",
        webSocketDebuggerUrl: `ws://127.0.0.1:${this.port}/cdp${suffix}`,
      });
    }

    if (path === "/json/list" || path === "/json/list/" || path === "/json" || path === "/json/") {
      const { targetInfos } = await this.pipe.send<{ targetInfos: TargetInfo[] }>(
        "Target.getTargets",
        {},
        { internal: true },
      );
      const pages = targetInfos
        .filter((t) => t.type === "page")
        .map((t) => ({
          id: t.targetId,
          type: t.type,
          title: t.title,
          url: t.url,
          webSocketDebuggerUrl: `ws://127.0.0.1:${this.port}/cdp`,
        }));
      return Response.json(pages);
    }

    if (path === "/cdp") {
      const principal =
        url.searchParams.get("principal") ??
        req.headers.get("x-belljar-principal") ??
        `driver-${randomUUID().slice(0, 6)}`;
      const roleParam = url.searchParams.get("role") ?? req.headers.get("x-belljar-role");
      const role: "owner" | "observer" = roleParam === "observer" ? "observer" : "owner";
      const ok = server.upgrade(req, {
        data: {
          clientId: `c_${randomUUID().slice(0, 8)}`,
          principal,
          role,
          autoAttach: false,
          discoverTargets: false,
          ownedSessions: new Set<string>(),
        },
      });
      if (ok) return undefined;
      return new Response("Upgrade failed", { status: 400 });
    }

    if (path === "/audit") {
      const stats: TurnStats = {
        arm: this.arm,
        cdpMode: this.cdpMode,
        epoch: this.epoch,
        paused: this.paused,
        stopped: this.stopped,
        controller: this.controller,
        totalWritesAllowed: this.totalWritesAllowed,
        totalWritesDeniedBusy: this.totalWritesDeniedBusy,
        totalWritesDeniedRevoked: this.totalWritesDeniedRevoked,
        totalWritesDeniedPaused: this.totalWritesDeniedPaused,
        totalQuietDenials: this.totalQuietDenials,
        totalObserverReadsAllowed: this.totalObserverReadsAllowed,
        totalObserverWritesDenied: this.totalObserverWritesDenied,
        quiesceBarriersRun: this.quiesceBarriersRun,
        quiesceBarrierMs: this.quiesceBarrierMs,
        workerWakes: this.workerWakes,
        stepDeduplications: this.stepDeduplications,
      };
      const forbiddenQuietWireCalls = this.pipe.wireLog.filter((w) => w.forbiddenInQuiet);
      const pageRuntimeEnableCalls = this.pipe.wireLog.filter(
        (w) => w.method === "Runtime.enable" && w.targetType === "page",
      );
      return Response.json({
        ok: true,
        sessionId: this.sessionId,
        pid: process.pid,
        chromePid: this.chromePid,
        stats,
        wireTotal: this.pipe.wireLog.length,
        forbiddenQuietWireCalls,
        pageRuntimeEnableCount: pageRuntimeEnableCalls.length,
        belljarExtId: this.belljarExtId || null,
        stagehandExtId: this.stagehandExtId || null,
      });
    }

    if (path === "/lease/state") {
      return Response.json({
        ok: true,
        epoch: this.epoch,
        controller: this.controller,
        paused: this.paused,
        stopped: this.stopped,
      });
    }

    if (req.method === "POST") {
      const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;

      if (path === "/lease/acquire") {
        const principal = String(body.principal ?? "unknown");
        const kind = (body.kind as Exclude<PrincipalKind, "observer">) ?? "driver";
        const exclusive = body.exclusive !== false;
        const res = await this.acquireTurn(principal, kind, exclusive);
        return Response.json(res, { status: res.ok ? 200 : 409 });
      }

      if (path === "/lease/release") {
        const principal = String(body.principal ?? "");
        const res = await this.releaseTurn(principal);
        return Response.json(res, { status: res.ok ? 200 : 409 });
      }

      if (path === "/lease/revoke") {
        const principal = typeof body.principal === "string" ? body.principal : undefined;
        const res = await this.revokeController(principal, String(body.reason ?? "revoke"));
        return Response.json(res);
      }

      if (path === "/sdk/pause") {
        const res = await this.pauseSession();
        return Response.json(res);
      }

      if (path === "/sdk/resume") {
        this.paused = false;
        this.revokedPrincipals.clear();
        return Response.json({ ok: true, epoch: this.epoch, paused: this.paused });
      }

      if (path === "/sdk/stop") {
        const res = await this.stopSession();
        return Response.json(res);
      }

      if (path === "/sdk/navigate") {
        const principal = String(body.principal ?? "sdk");
        const targetUrl = String(body.url ?? "about:blank");
        const res = await this.sdkNavigate(principal, targetUrl);
        return Response.json(res, { status: res.ok ? 200 : 409 });
      }

      if (path === "/sdk/snapshot") {
        const res = await this.sdkSnapshot(typeof body.urlPrefix === "string" ? body.urlPrefix : undefined);
        return Response.json(res, { status: res.ok ? 200 : 409 });
      }

      if (path === "/sdk/act") {
        const res = await this.sdkAct(body);
        return Response.json(res, { status: res.ok ? 200 : 409 });
      }

      if (path === "/human/takeover") {
        const principal = String(body.principal ?? "human");
        const res = await this.humanTakeover(principal);
        return Response.json(res, { status: res.ok ? 200 : 409 });
      }

      if (path === "/human/act") {
        const res = await this.humanAct(body);
        return Response.json(res, { status: res.ok ? 200 : 409 });
      }

      if (path === "/human/release") {
        const principal = String(body.principal ?? "human");
        const res = await this.releaseTurn(principal);
        return Response.json(res);
      }

      if (path === "/ext/kill-worker") {
        const res = await this.killBelljarWorker();
        return Response.json(res);
      }

      if (path === "/ext/wake-worker") {
        const t0 = performance.now();
        await this.ensureBelljarWorkerAttached();
        const ping = await this.evalOnBelljarWorker("globalThis.__belljarExt?.ping()");
        return Response.json({ ok: true, wakeMs: performance.now() - t0, ping });
      }

      if (path === "/shutdown") {
        setTimeout(() => {
          void this.close().then(() => process.exit(0));
        }, 20);
        return Response.json({ ok: true });
      }
    }

    return new Response("Not found", { status: 404 });
  }

  private async acquireTurn(
    principal: string,
    kind: Exclude<PrincipalKind, "observer">,
    exclusive: boolean,
  ): Promise<{ ok: boolean; code?: string; epoch: number; controller: ControllerLease | null; barrierMs?: number }> {
    if (this.stopped) {
      this.totalWritesDeniedPaused += 1;
      return { ok: false, code: "session_stopped", epoch: this.epoch, controller: this.controller };
    }
    if (this.paused && kind !== "human") {
      this.totalWritesDeniedPaused += 1;
      return { ok: false, code: "session_paused", epoch: this.epoch, controller: this.controller };
    }
    const revokedAt = this.revokedPrincipals.get(principal);
    if (revokedAt !== undefined && revokedAt >= this.epoch) {
      this.totalWritesDeniedRevoked += 1;
      return { ok: false, code: "controller_revoked", epoch: this.epoch, controller: this.controller };
    }
    if (this.transitionInProgress) {
      this.totalWritesDeniedBusy += 1;
      return { ok: false, code: "controller_busy", epoch: this.epoch, controller: this.controller };
    }
    if (this.controller && this.controller.principal !== principal) {
      this.totalWritesDeniedBusy += 1;
      return { ok: false, code: "controller_busy", epoch: this.epoch, controller: this.controller };
    }

    let barrierMs = 0;
    if (this.controller?.principal !== principal) {
      // Reserve synchronously before any await so 100 concurrent racers have strictly 1 winner!
      this.transitionInProgress = true;
      this.epoch += 1;
      const nextEpoch = this.epoch;
      this.controller = {
        principal,
        kind,
        epoch: nextEpoch,
        acquiredAt: Date.now(),
      };
      try {
        if (this.arm === "extension_barrier" && kind !== "sdk" && this.extTurnActive) {
          barrierMs = await this.runQuiesceBarrier(`handoff_to_${kind}`);
        }
        if (this.stopped || this.controller?.epoch !== nextEpoch) {
          this.totalWritesDeniedRevoked += 1;
          return { ok: false, code: "controller_revoked", epoch: this.epoch, controller: this.controller };
        }
        if (this.arm === "extension_barrier" && kind === "sdk") {
          await this.ensureBelljarWorkerAttached();
          if (this.stopped || this.controller?.epoch !== nextEpoch) {
            this.totalWritesDeniedRevoked += 1;
            return { ok: false, code: "controller_revoked", epoch: this.epoch, controller: this.controller };
          }
          await this.evalOnBelljarWorker(`globalThis.__belljarExt?.beginTurn(${nextEpoch})`);
          this.extTurnActive = true;
        }
      } finally {
        this.transitionInProgress = false;
      }
    }
    void exclusive;
    return { ok: true, epoch: this.epoch, controller: this.controller, barrierMs };
  }

  private async releaseTurn(
    principal: string,
  ): Promise<{ ok: boolean; code?: string; epoch: number; barrierMs?: number }> {
    if (!this.controller) {
      return { ok: true, epoch: this.epoch };
    }
    if (principal && this.controller.principal !== principal) {
      return { ok: false, code: "not_controller", epoch: this.epoch };
    }
    let barrierMs = 0;
    const prevKind = this.controller.kind;
    this.controller = null;
    this.epoch += 1;
    if (this.arm === "extension_barrier") {
      if (prevKind === "sdk" && this.extTurnActive) {
        barrierMs = await this.runQuiesceBarrier("sdk_release");
      } else if (prevKind === "driver" || prevKind === "human") {
        // Invalidate extension refs after raw driver / human may have mutated DOM
        await this.invalidateExtensionRefs();
      }
    } else if (prevKind === "driver" || prevKind === "human") {
      this.hostDocGen += 1;
      this.hostRefMap.clear();
    }
    return { ok: true, epoch: this.epoch, barrierMs };
  }

  private async revokeController(
    principal: string | undefined,
    reason: string,
  ): Promise<{ ok: boolean; epoch: number; revokedPrincipal: string | null; barrierMs: number }> {
    const target = principal ?? this.controller?.principal ?? null;
    this.epoch += 1;
    if (target) {
      this.revokedPrincipals.set(target, this.epoch);
    }
    const wasSdk = this.controller?.kind === "sdk";
    if (!principal || this.controller?.principal === principal) {
      this.controller = null;
    }
    const barrierMs =
      this.arm === "extension_barrier" && (wasSdk || this.extTurnActive)
        ? await this.runQuiesceBarrier(`revoke_${reason}`)
        : 0;
    return { ok: true, epoch: this.epoch, revokedPrincipal: target, barrierMs };
  }

  private async pauseSession(): Promise<{ ok: boolean; epoch: number; paused: boolean; barrierMs: number }> {
    this.paused = true;
    this.epoch += 1;
    if (this.controller && this.controller.kind !== "human") {
      this.revokedPrincipals.set(this.controller.principal, this.epoch);
      this.controller = null;
    }
    const barrierMs =
      this.arm === "extension_barrier" && this.extTurnActive
        ? await this.runQuiesceBarrier("pause")
        : 0;
    return { ok: true, epoch: this.epoch, paused: true, barrierMs };
  }

  private async stopSession(): Promise<{ ok: boolean; epoch: number; stopped: boolean; stopMs: number; barrierMs: number }> {
    const t0 = performance.now();
    this.stopped = true;
    this.paused = false;
    this.epoch += 1;
    if (this.controller) {
      this.revokedPrincipals.set(this.controller.principal, this.epoch);
      this.controller = null;
    }
    const barrierMs =
      this.arm === "extension_barrier" && this.extTurnActive
        ? await this.runQuiesceBarrier("stop_priority")
        : 0;
    const stopMs = performance.now() - t0;
    return { ok: true, epoch: this.epoch, stopped: true, stopMs, barrierMs };
  }

  private async humanTakeover(
    principal: string,
  ): Promise<{ ok: boolean; code?: string; epoch: number; prevController: string | null; barrierMs: number }> {
    if (this.stopped) {
      return { ok: false, code: "session_stopped", epoch: this.epoch, prevController: null, barrierMs: 0 };
    }
    const prev = this.controller?.principal ?? null;
    this.epoch += 1;
    if (prev && prev !== principal) {
      this.revokedPrincipals.set(prev, this.epoch);
    }
    this.revokedPrincipals.delete(principal);
    const barrierMs =
      this.arm === "extension_barrier" && this.extTurnActive
        ? await this.runQuiesceBarrier("human_takeover")
        : 0;
    this.controller = {
      principal,
      kind: "human",
      epoch: this.epoch,
      acquiredAt: Date.now(),
    };
    return { ok: true, epoch: this.epoch, prevController: prev, barrierMs };
  }

  private async ensureActivePageSession(urlPrefix?: string): Promise<string> {
    const { targetInfos } = await this.pipe.send<{ targetInfos: TargetInfo[] }>(
      "Target.getTargets",
      {},
      { internal: true },
    );
    for (const t of targetInfos) this.knownTargets.set(t.targetId, t);
    const pages = targetInfos.filter((t) => t.type === "page");
    let chosen: TargetInfo | undefined;
    if (urlPrefix) {
      chosen = pages.find((t) => t.url.startsWith(urlPrefix));
    }
    if (!chosen) {
      chosen = pages.find((t) => t.url.startsWith("http://127.0.0.1"));
    }
    if (!chosen) {
      chosen = pages.find((t) => t.targetId === this.primaryPageTargetId) ?? pages[0];
    }
    if (chosen && chosen.targetId !== this.primaryPageTargetId) {
      const att = await this.pipe.send<{ sessionId: string }>(
        "Target.attachToTarget",
        { targetId: chosen.targetId, flatten: true },
        { internal: true },
      );
      this.primaryPageTargetId = chosen.targetId;
      this.primaryPageSessionId = att.sessionId;
      this.pipe.sessionTargetTypes.set(this.primaryPageSessionId, "page");
      await this.pipe.send("Page.enable", {}, { sessionId: this.primaryPageSessionId, internal: true });
      this.isolatedContextId = null;
    }
    return this.primaryPageSessionId;
  }

  private async getIsolatedContextId(urlPrefix?: string): Promise<number> {
    await this.ensureActivePageSession(urlPrefix);
    if (this.isolatedContextId !== null) return this.isolatedContextId;
    const tree = await this.pipe.send<{ frameTree: { frame: { id: string } } }>(
      "Page.getFrameTree",
      {},
      { sessionId: this.primaryPageSessionId, internal: true },
    );
    const world = await this.pipe.send<{ executionContextId: number }>(
      "Page.createIsolatedWorld",
      {
        frameId: tree.frameTree.frame.id,
        worldName: "belljar-isolated",
        grantUniveralAccess: false,
      },
      { sessionId: this.primaryPageSessionId, internal: true },
    );
    this.isolatedContextId = world.executionContextId;
    return world.executionContextId;
  }

  private async evalHostIsolated<T = unknown>(expression: string, urlPrefix?: string): Promise<T> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const contextId = await this.getIsolatedContextId(urlPrefix);
      try {
        const res = await this.pipe.send<{
          result?: { value?: T };
          exceptionDetails?: { text?: string };
        }>(
          "Runtime.evaluate",
          {
            contextId,
            expression,
            awaitPromise: true,
            returnByValue: true,
          },
          { sessionId: this.primaryPageSessionId, principal: "sdk-isolated", internal: true },
        );
        if (res.exceptionDetails) {
          throw new Error(res.exceptionDetails.text ?? "Isolated eval error");
        }
        return res.result?.value as T;
      } catch (err) {
        this.isolatedContextId = null;
        if (attempt === 1) throw err;
      }
    }
    throw new Error("evalHostIsolated failed");
  }

  private async sdkNavigate(principal: string, targetUrl: string): Promise<Record<string, unknown>> {
    const turn = await this.acquireTurn(principal, "sdk", true);
    if (!turn.ok) return turn;
    this.totalWritesAllowed += 1;
    await this.pipe.send(
      "Page.navigate",
      { url: targetUrl },
      { sessionId: this.primaryPageSessionId, principal, cdpMode: this.cdpMode },
    );
    // Wait until document ready
    const deadline = Date.now() + 8000;
    this.isolatedContextId = null;
    while (Date.now() < deadline) {
      try {
        const state = await this.evalHostIsolated<string>("document.readyState");
        if (state === "complete" || state === "interactive") break;
      } catch {
        this.isolatedContextId = null;
      }
      await new Promise((r) => setTimeout(r, 30));
    }
    this.hostDocGen += 1;
    this.hostRefMap.clear();
    return { ok: true, epoch: this.epoch, url: targetUrl };
  }

  private async sdkSnapshot(urlPrefix?: string): Promise<Record<string, unknown>> {
    if (this.stopped) return { ok: false, code: "session_stopped" };
    if (this.arm === "extension_barrier") {
      await this.ensureBelljarWorkerAttached();
      const arg = urlPrefix ? JSON.stringify({ urlPrefix }) : "{}";
      const snap = await this.evalOnBelljarWorker<Record<string, unknown>>(
        `globalThis.__belljarExt?.snapshot(${arg})`,
      );
      return snap ?? { ok: false, code: "snapshot_failed" };
    }
    // Arm A/B: host-side isolated-world snapshot (0 Runtime.enable on page!)
    const snap = await this.evalHostIsolated<{
      url: string;
      title: string;
      stepCount: number;
      lastStatus: string;
      refs: Array<{ ref: string; tag: string; id: string; text: string; selector: string }>;
    }>(`(() => {
      const els = document.querySelectorAll("input, select, button, a[href]");
      const refs = [];
      let idx = 1;
      for (const el of els) {
        const ref = "e" + (idx++);
        const sel = el.id ? "#" + el.id : el.tagName.toLowerCase();
        refs.push({ ref, tag: el.tagName.toLowerCase(), id: el.id || "", text: (el.textContent || "").trim().slice(0, 80), selector: sel });
      }
      const sc = document.getElementById("step-count");
      const ls = document.getElementById("last-status");
      return {
        url: location.href,
        title: document.title,
        stepCount: sc ? Number(sc.textContent || "0") : 0,
        lastStatus: ls ? ls.textContent || "" : "",
        refs,
      };
    })()`);
    this.hostRefMap.clear();
    for (const r of snap.refs) {
      this.hostRefMap.set(r.ref, r.selector);
    }
    return { ok: true, docGen: this.hostDocGen, ...snap };
  }

  private async sdkAct(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const principal = String(body.principal ?? "sdk");
    const stepKey = typeof body.stepKey === "string" ? body.stepKey : undefined;
    const holdTurn = Boolean(body.holdTurn);
    const delayMs = typeof body.delayMs === "number" ? body.delayMs : 0;
    const reqDocGen = typeof body.docGen === "number" ? body.docGen : undefined;

    // Atomic admission gate (prevents two concurrent HTTP requests from both entering!)
    const turn = await this.acquireTurn(principal, "sdk", true);
    if (!turn.ok) {
      return turn;
    }
    const myEpoch = turn.epoch;

    if (stepKey && this.stepJournal.has(stepKey)) {
      this.stepDeduplications += 1;
      const existing = this.stepJournal.get(stepKey)!;
      if (!holdTurn) await this.releaseTurn(principal);
      return { ok: true, deduplicated: true, stepKey, priorState: existing.state, epoch: myEpoch };
    }

    if (this.arm === "extension_barrier") {
      try {
        await this.ensureBelljarWorkerAttached();
        if (this.stopped || this.epoch !== myEpoch) {
          this.totalWritesDeniedRevoked += 1;
          return { ok: false, code: "turn_fenced_before_dispatch", epoch: this.epoch };
        }
        // Note: intentionally allow testing worker-side deduplication by letting
        // body.bypassHostJournal skip host dedupe when explicitly testing MV3 SW wake dedupe!
        if (stepKey && !body.bypassHostJournal) {
          this.stepJournal.set(stepKey, { state: "dispatched" });
        }
        const payload = {
          epoch: myEpoch,
          stepKey,
          docGen: reqDocGen,
          ref: body.ref,
          selector: body.selector ?? "#commit-btn",
          action: body.action ?? "commit_step",
          note: body.note,
          value: body.value,
          stepNo: body.stepNo,
          nonce: body.nonce,
          delayMs,
          urlPrefix: body.urlPrefix,
        };
        this.totalWritesAllowed += 1;
        const res = await this.evalOnBelljarWorker<Record<string, unknown>>(
          `globalThis.__belljarExt?.act(${JSON.stringify(payload)})`,
          10_000,
        );
        if (res?.deduplicated) {
          this.stepDeduplications += 1;
        }
        if (stepKey && res?.ok && !body.bypassHostJournal) {
          this.stepJournal.set(stepKey, { state: "committed", result: res });
        }
        return { ...(res ?? { ok: false, code: "ext_act_failed" }), epoch: myEpoch };
      } finally {
        if (!holdTurn && this.controller?.principal === principal) {
          await this.releaseTurn(principal);
        }
      }
    }

    // Arm A/B: Host-side isolated-world executor
    try {
      if (reqDocGen !== undefined && reqDocGen !== this.hostDocGen) {
        return { ok: false, code: "stale_ref", currentDocGen: this.hostDocGen, requestedDocGen: reqDocGen };
      }
      if (delayMs > 0) {
        await new Promise((r) => setTimeout(r, delayMs));
        if (this.stopped || this.paused || this.epoch !== myEpoch) {
          this.totalWritesDeniedRevoked += 1;
          return { ok: false, code: "controller_revoked", epoch: this.epoch };
        }
      }
      if (stepKey) {
        this.stepJournal.set(stepKey, { state: "dispatched" });
      }
      const selector =
        (typeof body.ref === "string" ? this.hostRefMap.get(body.ref) : undefined) ??
        (typeof body.selector === "string" ? body.selector : "#commit-btn");
      const stepNo = body.stepNo ?? 1;
      const nonce = String(body.nonce ?? `sdk-${stepNo}`);
      const note = String(body.note ?? `sdk:${nonce}`);

      // Final epoch fence right before touching Chrome pipe
      if (this.stopped || this.paused || this.epoch !== myEpoch) {
        this.totalWritesDeniedRevoked += 1;
        return { ok: false, code: "controller_revoked", epoch: this.epoch };
      }
      this.totalWritesAllowed += 1;
      const res = await this.evalHostIsolated<Record<string, unknown>>(`(async () => {
        const target = document.querySelector(${JSON.stringify(selector)});
        if (!target) return { ok: false, code: "selector_not_found" };
        const noteInput = document.getElementById("note-input");
        if (noteInput) {
          noteInput.value = ${JSON.stringify(note)};
          noteInput.dispatchEvent(new Event("input", { bubbles: true }));
        }
        target.dataset.step = ${JSON.stringify(String(stepNo))};
        target.dataset.nonce = ${JSON.stringify(nonce)};
        const countEl = document.getElementById("step-count");
        const before = countEl ? Number(countEl.textContent || "0") : 0;
        target.click();
        const deadline = Date.now() + 4000;
        while (Date.now() < deadline) {
          const cur = countEl ? Number(countEl.textContent || "0") : 0;
          if (cur > before) {
            const st = document.getElementById("last-status");
            return { ok: true, stepCount: cur, lastStatus: st ? st.textContent || "" : "" };
          }
          await new Promise(r => setTimeout(r, 10));
        }
        return { ok: false, code: "commit_timeout" };
      })()`);
      if (stepKey && res?.ok) {
        this.stepJournal.set(stepKey, { state: "committed", result: res });
      }
      return { ...res, epoch: myEpoch };
    } finally {
      if (!holdTurn && this.controller?.principal === principal) {
        await this.releaseTurn(principal);
      }
    }
  }

  private async humanAct(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const principal = String(body.principal ?? "human");
    const holdTurn = Boolean(body.holdTurn);
    const turn = await this.acquireTurn(principal, "human", true);
    if (!turn.ok) return turn;
    const myEpoch = turn.epoch;
    try {
      const selector = typeof body.selector === "string" ? body.selector : "#commit-btn";
      const stepNo = body.stepNo ?? 1;
      const nonce = String(body.nonce ?? `human-${stepNo}`);
      const note = String(body.note ?? `human:${nonce}`);
      if (this.stopped || this.epoch !== myEpoch) {
        this.totalWritesDeniedRevoked += 1;
        return { ok: false, code: "controller_revoked", epoch: this.epoch };
      }
      this.totalWritesAllowed += 1;
      const res = await this.evalHostIsolated<Record<string, unknown>>(`(async () => {
        const target = document.querySelector(${JSON.stringify(selector)});
        if (!target) return { ok: false, code: "selector_not_found" };
        const noteInput = document.getElementById("note-input");
        if (noteInput) {
          noteInput.value = ${JSON.stringify(note)};
          noteInput.dispatchEvent(new Event("input", { bubbles: true }));
        }
        target.dataset.step = ${JSON.stringify(String(stepNo))};
        target.dataset.nonce = ${JSON.stringify(nonce)};
        const countEl = document.getElementById("step-count");
        const before = countEl ? Number(countEl.textContent || "0") : 0;
        target.click();
        const deadline = Date.now() + 4000;
        while (Date.now() < deadline) {
          const cur = countEl ? Number(countEl.textContent || "0") : 0;
          if (cur > before) {
            const st = document.getElementById("last-status");
            return { ok: true, stepCount: cur, lastStatus: st ? st.textContent || "" : "" };
          }
          await new Promise(r => setTimeout(r, 10));
        }
        return { ok: false, code: "commit_timeout" };
      })()`);
      return { ...res, epoch: myEpoch };
    } finally {
      if (!holdTurn && this.controller?.principal === principal) {
        await this.releaseTurn(principal);
      }
    }
  }

  private async killBelljarWorker(): Promise<Record<string, unknown>> {
    if (this.arm !== "extension_barrier") {
      return { ok: true, note: "no_extension_worker_in_arm_ab" };
    }
    const prevTarget = this.belljarSwTargetId;
    if (prevTarget) {
      await this.pipe
        .send("Target.closeTarget", { targetId: prevTarget }, { internal: true })
        .catch(() => {});
    }
    this.belljarSwTargetId = "";
    this.belljarSwSessionId = "";
    await new Promise((r) => setTimeout(r, 120));
    return { ok: true, killedTargetId: prevTarget };
  }

  private handleWsOpen(ws: ServerWebSocket<WsClientData>): void {
    this.clients.set(ws.data.clientId, ws);
  }

  private handleWsClose(ws: ServerWebSocket<WsClientData>): void {
    this.clients.delete(ws.data.clientId);
    if (this.controller?.principal === ws.data.principal) {
      // Only release if no other socket for the same principal (e.g. Stagehand client+ext) remains open
      let stillConnected = false;
      for (const [, other] of this.clients) {
        if (other.data.principal === ws.data.principal) {
          stillConnected = true;
          break;
        }
      }
      if (!stillConnected) {
        this.controller = null;
        this.epoch += 1;
      }
    }
    for (const sid of ws.data.ownedSessions) {
      this.sessionToClient.delete(sid);
      this.pipe.sessionTargetTypes.delete(sid);
      void this.pipe
        .send("Target.detachFromTarget", { sessionId: sid }, { internal: true })
        .catch(() => {});
    }
    ws.data.ownedSessions.clear();
  }

  private sendRpcError(
    ws: ServerWebSocket<WsClientData>,
    id: number | undefined,
    code: number,
    message: string,
    sessionId?: string,
  ): void {
    if (id === undefined) return;
    const payload: Record<string, unknown> = { id, error: { code, message } };
    if (sessionId) payload.sessionId = sessionId;
    this.sendWsSafe(ws, JSON.stringify(payload));
  }

  private sendRpcResult(
    ws: ServerWebSocket<WsClientData>,
    id: number | undefined,
    result: unknown,
    sessionId?: string,
  ): void {
    if (id === undefined) return;
    const payload: Record<string, unknown> = { id, result };
    if (sessionId) payload.sessionId = sessionId;
    this.sendWsSafe(ws, JSON.stringify(payload));
  }

  private async handleWsMessage(ws: ServerWebSocket<WsClientData>, raw: string): Promise<void> {
    let msg: { id?: number; method?: string; params?: Record<string, unknown>; sessionId?: string };
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    const { id, method, params, sessionId } = msg;
    if (typeof method !== "string" || !method.includes(".")) {
      this.sendRpcError(ws, id, -32600, "Invalid CDP request", sessionId);
      return;
    }

    const dotIdx = method.indexOf(".");
    const domain = method.slice(0, dotIdx);
    const targetType = sessionId
      ? (this.pipe.sessionTargetTypes.get(sessionId) ?? "other")
      : "browser";

    // 1. Observer role enforcement (read-only only!)
    if (ws.data.role === "observer") {
      if (!OBSERVER_READ_ONLY_METHODS.has(method)) {
        this.totalObserverWritesDenied += 1;
        this.sendRpcError(ws, id, CDP_FORBIDDEN_CODE, `CDP method "${method}" forbidden for observer`, sessionId);
        return;
      }
      this.totalObserverReadsAllowed += 1;
    }

    // 2. Host-isolation & Quiet mode policy enforcement (R13)
    const isCompatAllowedAudits = method === "Audits.enable" && this.cdpMode === "compat";
    if (!isCompatAllowedAudits && (BLOCKED_DOMAINS.has(domain) || BLOCKED_METHODS.has(method))) {
      this.totalQuietDenials += 1;
      this.sendRpcError(ws, id, CDP_FORBIDDEN_CODE, `CDP method "${method}" blocked by policy`, sessionId);
      return;
    }
    if (domain === "Extensions") {
      if (!this.allowStagehandExt) {
        this.totalQuietDenials += 1;
        this.sendRpcError(
          ws,
          id,
          CDP_FORBIDDEN_CODE,
          `CDP method "${method}" requires declared extensions=stagehand-v4 mode`,
          sessionId,
        );
        return;
      }
      if (method !== "Extensions.getExtensions" && method !== "Extensions.loadUnpacked") {
        this.totalQuietDenials += 1;
        this.sendRpcError(ws, id, CDP_FORBIDDEN_CODE, `CDP method "${method}" blocked`, sessionId);
        return;
      }
      if (method === "Extensions.loadUnpacked") {
        const reqPath = typeof params?.path === "string" ? params.path : "";
        let realReq = "";
        let realAllowed = "";
        try {
          realReq = realpathSync(reqPath);
          realAllowed = realpathSync(this.stagehandExtDir);
        } catch {
          realReq = resolve(reqPath);
          realAllowed = resolve(this.stagehandExtDir);
        }
        if (realReq !== realAllowed) {
          this.totalQuietDenials += 1;
          this.sendRpcError(
            ws,
            id,
            CDP_FORBIDDEN_CODE,
            `Extensions.loadUnpacked only allows pinned Stagehand extension directory`,
            sessionId,
          );
          return;
        }
      }
    }
    if (method === "Runtime.enable" && this.cdpMode === "quiet" && targetType !== "service_worker") {
      this.totalQuietDenials += 1;
      this.sendRpcError(
        ws,
        id,
        CDP_FORBIDDEN_CODE,
        'CDP method "Runtime.enable" is disabled in quiet mode (use cdp=compat)',
        sessionId,
      );
      return;
    }

    // 3. Determine whether this CDP method requires controller turn (I1: unknown/effectful require control)
    const isSafeShared = SAFE_SHARED_METHODS.has(method);
    const isStagehandWatchdogCreate =
      method === "Target.createTarget" &&
      params?.url === "about:blank#stagehand-client-connection" &&
      params?.hidden === true;

    let acquiredTransientTurn = false;
    if (!isSafeShared && !isStagehandWatchdogCreate) {
      if (this.stopped) {
        this.totalWritesDeniedPaused += 1;
        this.sendRpcError(ws, id, CDP_CONTROLLER_REVOKED_CODE, "session_stopped", sessionId);
        return;
      }
      if (this.paused) {
        this.totalWritesDeniedPaused += 1;
        this.sendRpcError(ws, id, CDP_CONTROLLER_REVOKED_CODE, "session_paused", sessionId);
        return;
      }
      const revokedAt = this.revokedPrincipals.get(ws.data.principal);
      if (revokedAt !== undefined && revokedAt >= this.epoch) {
        this.totalWritesDeniedRevoked += 1;
        this.sendRpcError(ws, id, CDP_CONTROLLER_REVOKED_CODE, "controller_revoked", sessionId);
        return;
      }
      if (this.controller && this.controller.principal !== ws.data.principal) {
        this.totalWritesDeniedBusy += 1;
        this.sendRpcError(ws, id, CDP_CONTROLLER_BUSY_CODE, "controller_busy", sessionId);
        return;
      }
      if (!this.controller) {
        const res = await this.acquireTurn(ws.data.principal, "driver", true);
        if (!res.ok) {
          this.sendRpcError(ws, id, CDP_CONTROLLER_BUSY_CODE, res.code ?? "controller_busy", sessionId);
          return;
        }
        acquiredTransientTurn = true;
      }
      this.totalWritesAllowed += 1;
    }

    try {
      // 4. Multiplexed Target management so multiple real upstream drivers coexist on one Chrome pipe
      if (method === "Target.setDiscoverTargets") {
        ws.data.discoverTargets = Boolean(params?.discover);
        if (ws.data.discoverTargets) {
          const { targetInfos } = await this.pipe.send<{ targetInfos: TargetInfo[] }>(
            "Target.getTargets",
            {},
            { internal: true },
          );
          for (const info of targetInfos) {
            this.knownTargets.set(info.targetId, info);
            this.sendWsSafe(ws, JSON.stringify({ method: "Target.targetCreated", params: { targetInfo: info } }));
          }
        }
        this.sendRpcResult(ws, id, {}, sessionId);
        return;
      }

      if (method === "Target.setAutoAttach") {
        if (sessionId) {
          // Session-scoped auto-attach (e.g. Playwright page subframes/workers): acknowledge cleanly
          this.sendRpcResult(ws, id, {}, sessionId);
          return;
        }
        const autoAttach = Boolean(params?.autoAttach);
        ws.data.autoAttach = autoAttach;
        if (autoAttach) {
          const { targetInfos } = await this.pipe.send<{ targetInfos: TargetInfo[] }>(
            "Target.getTargets",
            {},
            { internal: true },
          );
          for (const info of targetInfos) {
            this.knownTargets.set(info.targetId, info);
            if (info.type === "page") {
              await this.attachTargetForClient(ws, info);
            }
          }
        }
        this.sendRpcResult(ws, id, {}, sessionId);
        return;
      }

      if (method === "Target.attachToTarget") {
        const targetId = String(params?.targetId ?? "");
        const att = await this.pipe.send<{ sessionId: string }>(
          "Target.attachToTarget",
          { targetId, flatten: params?.flatten !== false },
          { principal: ws.data.principal, cdpMode: this.cdpMode, allowStagehandExt: this.allowStagehandExt },
        );
        const info = this.knownTargets.get(targetId);
        const tType =
          info?.type === "page"
            ? "page"
            : info?.type === "service_worker"
              ? "service_worker"
              : "other";
        this.pipe.sessionTargetTypes.set(att.sessionId, tType);
        ws.data.ownedSessions.add(att.sessionId);
        this.sessionToClient.set(att.sessionId, ws.data.clientId);
        if (info) {
          this.sendWsSafe(
            ws,
            JSON.stringify({
              method: "Target.attachedToTarget",
              params: { sessionId: att.sessionId, targetInfo: info, waitingForDebugger: false },
            }),
          );
        }
        this.sendRpcResult(ws, id, att, sessionId);
        return;
      }

      if (method === "Target.detachFromTarget") {
        const detachSid = typeof params?.sessionId === "string" ? params.sessionId : sessionId;
        if (detachSid && ws.data.ownedSessions.has(detachSid)) {
          ws.data.ownedSessions.delete(detachSid);
          this.sessionToClient.delete(detachSid);
          this.pipe.sessionTargetTypes.delete(detachSid);
          await this.pipe
            .send("Target.detachFromTarget", { sessionId: detachSid }, { internal: true })
            .catch(() => {});
        }
        this.sendRpcResult(ws, id, {}, sessionId);
        return;
      }

      if (method === "Target.getTargets") {
        const res = await this.pipe.send<{ targetInfos: TargetInfo[] }>(
          "Target.getTargets",
          params,
          { principal: ws.data.principal, cdpMode: this.cdpMode, allowStagehandExt: this.allowStagehandExt },
        );
        for (const info of res.targetInfos) {
          this.knownTargets.set(info.targetId, info);
        }
        // Hide Belljar's internal extension SW from external clients to avoid cross-extension confusion
        const filtered = this.belljarExtId
          ? res.targetInfos.filter((t) => !t.url.startsWith(`chrome-extension://${this.belljarExtId}/`))
          : res.targetInfos;
        this.sendRpcResult(ws, id, { targetInfos: filtered }, sessionId);
        return;
      }

      if (method === "Extensions.getExtensions") {
        const res = await this.pipe.send<{ extensions: Array<{ id: string; name: string; enabled: boolean; path?: string }> }>(
          "Extensions.getExtensions",
          params,
          { principal: ws.data.principal, cdpMode: this.cdpMode, allowStagehandExt: this.allowStagehandExt },
        );
        const filtered = this.belljarExtId
          ? res.extensions.filter((e) => e.id !== this.belljarExtId)
          : res.extensions;
        this.sendRpcResult(ws, id, { extensions: filtered }, sessionId);
        return;
      }

      if (method === "Extensions.loadUnpacked") {
        const res = await this.pipe.send<{ id: string }>(
          "Extensions.loadUnpacked",
          params,
          { principal: ws.data.principal, cdpMode: this.cdpMode, allowStagehandExt: this.allowStagehandExt },
        );
        this.stagehandExtId = res.id;
        this.sendRpcResult(ws, id, res, sessionId);
        return;
      }

      // Forward all other allowed CDP commands directly over Chrome's pipe
      const result = await this.pipe.send(method, params, {
        sessionId,
        principal: ws.data.principal,
        cdpMode: this.cdpMode,
        allowStagehandExt: this.allowStagehandExt,
      });
      this.sendRpcResult(ws, id, result, sessionId);
    } catch (err) {
      const cdpCode = (err as { cdpCode?: number })?.cdpCode ?? -32000;
      this.sendRpcError(ws, id, cdpCode, err instanceof Error ? err.message : String(err), sessionId);
    } finally {
      if (acquiredTransientTurn && this.controller?.principal === ws.data.principal) {
        await this.releaseTurn(ws.data.principal);
      }
    }
  }

  async close(): Promise<void> {
    try {
      this.server?.stop(true);
    } catch {
      // ignore
    }
    await this.pipe?.close();
  }
}

// Standalone CLI mode: supports spawning a detached SessionOwner OR a replaceable ControlPlane
// so compat.ts can run a genuine SIGKILL control_plane_restart test!
if (import.meta.main) {
  const args = process.argv.slice(2);
  const mode = args[0];

  if (mode === "--session") {
    const getArg = (name: string, fallback = "") => {
      const idx = args.indexOf(name);
      return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback;
    };
    const arm = (getArg("--arm", "host_arbiter") as ArmKind);
    const cdpMode = (getArg("--cdp-mode", "compat") as CdpMode);
    const allowStagehandExt = args.includes("--stagehand-ext");
    const token = getArg("--token", `tok_${randomUUID().replace(/-/g, "")}`);
    const sessionId = getArg("--session-id", `s_${randomUUID().slice(0, 8)}`);
    const readyFile = getArg("--ready-file", "");

    const owner = new SessionOwner({
      arm,
      cdpMode,
      allowStagehandExt,
      token,
      sessionId,
    });
    await owner.start();
    const meta = {
      sessionId: owner.sessionId,
      token: owner.token,
      httpOrigin: owner.httpOrigin,
      cdpWsUrl: owner.cdpWsUrl,
      pid: process.pid,
      chromePid: owner.chromePid,
      arm: owner.arm,
      cdpMode: owner.cdpMode,
    };
    if (readyFile) {
      writeFileSync(readyFile, JSON.stringify(meta));
    } else {
      console.log(JSON.stringify(meta));
    }

    const cleanup = async () => {
      await owner.close();
      process.exit(0);
    };
    process.on("SIGTERM", () => void cleanup());
    process.on("SIGINT", () => void cleanup());
  } else if (mode === "--control") {
    const getArg = (name: string, fallback = "") => {
      const idx = args.indexOf(name);
      return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback;
    };
    const stateFile = getArg("--state-file", join(tmpdir(), "p10-control-state.json"));
    const port = Number(getArg("--port", "0"));
    const readyFile = getArg("--ready-file", "");

    interface ControlEntry {
      sessionId: string;
      token: string;
      httpOrigin: string;
      cdpWsUrl: string;
      pid: number;
      chromePid: number;
      arm: ArmKind;
      cdpMode: CdpMode;
    }

    const loadState = (): Record<string, ControlEntry> => {
      if (!existsSync(stateFile)) return {};
      try {
        return JSON.parse(readFileSync(stateFile, "utf8")) as Record<string, ControlEntry>;
      } catch {
        return {};
      }
    };
    const saveState = (st: Record<string, ControlEntry>) => {
      writeFileSync(stateFile, JSON.stringify(st, null, 2));
    };

    const sessions = loadState();
    // Re-adopt live sessions on startup!
    const adopted: string[] = [];
    for (const [sid, entry] of Object.entries(sessions)) {
      try {
        const res = await fetch(`${entry.httpOrigin}/health`, { signal: AbortSignal.timeout(1000) });
        if (res.ok) {
          adopted.push(sid);
        } else {
          delete sessions[sid];
        }
      } catch {
        delete sessions[sid];
      }
    }
    saveState(sessions);

    const server = Bun.serve({
      hostname: "127.0.0.1",
      port,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/health") {
          return Response.json({ ok: true, pid: process.pid, adopted, sessionCount: Object.keys(sessions).length });
        }
        if (url.pathname === "/sessions" && req.method === "POST") {
          const entry = (await req.json()) as ControlEntry;
          sessions[entry.sessionId] = entry;
          saveState(sessions);
          return Response.json({ ok: true, session: entry });
        }
        if (url.pathname.startsWith("/sessions/") && req.method === "GET") {
          const sid = url.pathname.slice("/sessions/".length);
          const entry = sessions[sid];
          if (!entry) return Response.json({ ok: false, code: "not_found" }, { status: 404 });
          // Verify live adoption
          const h = await fetch(`${entry.httpOrigin}/health`, { signal: AbortSignal.timeout(1000) }).catch(() => null);
          if (!h || !h.ok) return Response.json({ ok: false, code: "session_gone" }, { status: 410 });
          const health = await h.json();
          return Response.json({ ok: true, session: entry, health });
        }
        return new Response("Not found", { status: 404 });
      },
    });

    const info = {
      pid: process.pid,
      port: server.port,
      origin: `http://127.0.0.1:${server.port}`,
      adopted,
    };
    if (readyFile) {
      writeFileSync(readyFile, JSON.stringify(info));
    } else {
      console.log(JSON.stringify(info));
    }
  }
}
