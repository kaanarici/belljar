import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { resolve } from "node:path";
import type { SpawnVmmRequest, VmmProcessHandle, VmmSpawner } from "./provider-types.ts";
import {
  GUEST_INIT_PROTOCOL,
  type GuestBindRequest,
  type GuestBoundReceipt,
  type GuestPrewarmedReceipt,
  type GuestPrewarmRequest,
  type GuestReadyMessage,
  VSOCK_CONTROL_PORT,
  VSOCK_EGRESS_PORT,
  VSOCK_MAINTENANCE_PORT,
} from "./vsock-protocol.ts";

export interface MockFirecrackerBehavior {
  firecrackerVersion?: string;
  chromeDigest: string;
  engineVersion?: string;
  vmgenidForkCountOnSnapshot?: number;
  crngReseededOnSnapshot?: boolean;
  nicCount?: number;
  chromePageCacheWarm?: boolean;
  corruptBoundNonce?: boolean;
  corruptEngineDigest?: string;
  echoImageDigestAsEngineDigest?: boolean;
  chromeReady?: boolean;
  preattachBlankTarget?: boolean;
  failPreattachedSession?: boolean;
  dropControlOnNavigate?: boolean;
  /** Emulates a guest that predates `PREWARM` and clock sync (no `prewarmCapable` / `clockSynced`). */
  legacyGuest?: boolean;
  /** Chrome fails to launch on `PREWARM`. */
  failPrewarm?: boolean;
  /** CDP methods the mock never answers (a call still in flight when the VM is snapshotted). */
  holdCdpMethods?: readonly string[];
  /** Number of initial killAndReap() calls that report `{ exited: false }` before confirming exit. */
  refuseExitCount?: number;
  /** Optional delay (ms) on PUT /actions (InstanceStart) to test concurrent ready()/end() interleavings. */
  startInstanceDelayMs?: number;
  /** Callback fired every time killAndReap() is invoked on a mock VMM. */
  onKillAndReap?: (instance: MockFirecrackerInstance, callNumber: number) => void;
  onApiCall?: (method: string, path: string, body: unknown) => void;
  /** Runs before BOUND is sent; resolve `"drop"` to reset the stream instead of answering. */
  onBind?: (
    instance: MockFirecrackerInstance,
    req: GuestBindRequest,
  ) => Promise<"drop" | undefined> | undefined;
  onVmmCreated?: (instance: MockFirecrackerInstance) => void;
}

export interface MockFirecrackerInstance {
  readonly id: string;
  readonly pid: number;
  readonly apiSocketPath: string;
  readonly vsockUdsPath: string;
  readonly workDir: string;
  readonly apiCalls: Array<{ method: string; path: string; body: unknown }>;
  readonly cdpMethods: string[];
  readonly cdpCalls: Array<{ id: number; method: string; sessionId?: string }>;
  state: "Not started" | "Running" | "Paused";
  lastBind?: GuestBindRequest;
  readonly prewarms: GuestPrewarmRequest[];
  /** `DROP_CACHES` requests answered on the maintenance port (legacy guests refuse the port). */
  readonly cacheDrops: number;
  /** `snapshot_path` this VMM was restored from, if any. */
  readonly restoredFrom?: string;
  /** Absolute host path of the vsock UDS the guest is reachable on. */
  readonly activeVsockPath: string;
  closeControlSockets(): void;
  sendHttpOverEgressUds(targetUrl: string): Promise<{ statusCode: number; body: string }>;
}

/** Guest state the mock persists into `vmstate.bin`, mirroring what a real snapshot captures. */
interface MockSnapshotState {
  readonly mockSnapshot: 1;
  /** `uds_path` exactly as configured via `PUT /vsock` (real Firecracker stores it literally). */
  readonly udsPath: string;
  readonly chromeLive: boolean;
  readonly warmChrome: boolean;
  readonly nicCount: number;
  readonly tabs?: MockTabs;
}

/** Chrome page targets and flat CDP sessions; a snapshot carries them like real guest memory would. */
interface MockTabs {
  /** targetId -> url */
  targets: Record<string, string>;
  /** sessionId -> targetId */
  sessions: Record<string, string>;
  /** Sessions of closed targets: CDP rejects them like real Chrome does. */
  gone: string[];
  targetCount: number;
  sessionCount: number;
}

function parseMockSnapshotState(raw: string): MockSnapshotState | undefined {
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const rec = parsed as Record<string, unknown>;
  if (rec.mockSnapshot !== 1 || typeof rec.udsPath !== "string") return undefined;
  return {
    mockSnapshot: 1,
    udsPath: rec.udsPath,
    chromeLive: rec.chromeLive === true,
    warmChrome: rec.warmChrome === true,
    nicCount: typeof rec.nicCount === "number" ? rec.nicCount : 0,
    ...(typeof rec.tabs === "object" && rec.tabs !== null ? { tabs: rec.tabs as MockTabs } : {}),
  };
}

let mockPidCounter = 900_000;

function readRequestBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

export function createMockFirecrackerSpawner(behavior: MockFirecrackerBehavior): VmmSpawner {
  return async (req: SpawnVmmRequest): Promise<VmmProcessHandle> => {
    const pid = ++mockPidCounter;
    const fcVersion = behavior.firecrackerVersion ?? "1.18.0";
    const engineVersion = behavior.engineVersion ?? "159.0.8154.58";
    const apiCalls: Array<{ method: string; path: string; body: unknown }> = [];
    const cdpMethods: string[] = [];
    const cdpCalls: Array<{ id: number; method: string; sessionId?: string }> = [];
    const controlSockets = new Set<net.Socket>();
    let vsockServer: net.Server | null = null;
    let activeVsockPath = req.vsockUdsPath;
    let configuredUdsPath = req.vsockUdsPath;
    let restoredFrom: string | undefined;
    let chromeLive = false;
    let alive = true;
    let remainingRefusedExits = behavior.refuseExitCount ?? 0;
    let killCallCount = 0;
    let vmState: "Not started" | "Running" | "Paused" = "Not started";
    let snapshotRestored = false;
    let warmChromeBootArg = false;
    let configuredNicCount = 0;
    let lastBind: GuestBindRequest | undefined;
    const prewarms: GuestPrewarmRequest[] = [];
    let cacheDrops = 0;
    let currentUrl = "about:blank";
    let tabs: MockTabs = { targets: {}, sessions: {}, gone: [], targetCount: 0, sessionCount: 0 };

    const instance: MockFirecrackerInstance = {
      id: req.id,
      pid,
      apiSocketPath: req.apiSocketPath,
      vsockUdsPath: req.vsockUdsPath,
      workDir: req.workDir,
      apiCalls,
      cdpMethods,
      cdpCalls,
      get state() {
        return vmState;
      },
      set state(next) {
        vmState = next;
      },
      get lastBind() {
        return lastBind;
      },
      prewarms,
      get cacheDrops() {
        return cacheDrops;
      },
      get restoredFrom() {
        return restoredFrom;
      },
      get activeVsockPath() {
        return activeVsockPath;
      },
      closeControlSockets() {
        for (const s of controlSockets) s.destroy();
        controlSockets.clear();
      },
      sendHttpOverEgressUds(targetUrl: string) {
        const egressPath = `${activeVsockPath}_${VSOCK_EGRESS_PORT}`;
        return new Promise((resolve, reject) => {
          const parsed = new URL(targetUrl);
          const proxyReq = http.request(
            {
              socketPath: egressPath,
              method: "GET",
              path: targetUrl,
              headers: { host: parsed.host, connection: "close" },
            },
            (res) => {
              const chunks: Buffer[] = [];
              res.on("data", (c: Buffer) => chunks.push(c));
              res.on("end", () => {
                resolve({
                  statusCode: res.statusCode ?? 0,
                  body: Buffer.concat(chunks).toString("utf8"),
                });
              });
            },
          );
          proxyReq.on("error", reject);
          proxyReq.end();
        });
      },
    };

    const startVsockServer = async (udsPath: string) => {
      if (vsockServer) return;
      activeVsockPath = udsPath;
      if (existsSync(udsPath)) {
        try {
          unlinkSync(udsPath);
        } catch {
          // ignore
        }
      }

      vsockServer = net.createServer((socket) => {
        controlSockets.add(socket);
        socket.once("close", () => controlSockets.delete(socket));
        socket.on("error", () => {});

        let buf: Buffer = Buffer.alloc(0);
        let stage: "await_connect" | "await_bind" | "maintenance" | "cdp" = "await_connect";

        const sendLine = (line: string) => {
          if (!socket.destroyed) socket.write(`${line}\n`);
        };

        const handleLine = (line: string) => {
          if (stage === "await_connect") {
            if (line === `CONNECT ${VSOCK_CONTROL_PORT}`) {
              sendLine(`OK ${10_000 + (pid % 1000)}`);
              const forkCount = snapshotRestored ? (behavior.vmgenidForkCountOnSnapshot ?? 1) : 0;
              const crngReseeded = snapshotRestored ? (behavior.crngReseededOnSnapshot ?? true) : true;
              const readyMsg: GuestReadyMessage = chromeLive
                ? {
                    type: "GUEST_READY",
                    protocol: GUEST_INIT_PROTOCOL,
                    state: "RESTORED",
                    restored: true,
                    chromeReady: behavior.chromeReady ?? true,
                    chromeVersion: engineVersion,
                    chromeDigest: behavior.chromeDigest,
                    vmgenidForkCount: forkCount,
                    crngReseeded,
                    nicCount: behavior.nicCount ?? configuredNicCount,
                  }
                : {
                    type: "GUEST_READY",
                    protocol: GUEST_INIT_PROTOCOL,
                    state: "UNBOUND",
                    vmgenidForkCount: forkCount,
                    crngReseeded,
                    nicCount: behavior.nicCount ?? configuredNicCount,
                    chromePageCacheWarm: behavior.chromePageCacheWarm ?? snapshotRestored,
                    chromePrewarmed: warmChromeBootArg,
                    preattachedReady: warmChromeBootArg && behavior.preattachBlankTarget !== false,
                    ...(behavior.legacyGuest ? {} : { prewarmCapable: true }),
                  };
              sendLine(JSON.stringify(readyMsg));
              stage = "await_bind";
            } else if (line === `CONNECT ${VSOCK_MAINTENANCE_PORT}` && !behavior.legacyGuest) {
              sendLine(`OK ${20_000 + (pid % 1000)}`);
              stage = "maintenance";
            } else {
              socket.destroy();
            }
            return;
          }

          if (stage === "maintenance") {
            const ok = line === JSON.stringify({ type: "DROP_CACHES" });
            if (ok) cacheDrops += 1;
            sendLine(JSON.stringify({ type: "CACHES_DROPPED", ok }));
            socket.end();
            return;
          }

          if (stage === "await_bind") {
            const forkCount = snapshotRestored ? (behavior.vmgenidForkCountOnSnapshot ?? 1) : 0;
            const crngReseeded = snapshotRestored ? (behavior.crngReseededOnSnapshot ?? true) : true;
            const frame = JSON.parse(line) as GuestBindRequest | GuestPrewarmRequest;
            const clock = (hostTimeMs: number) =>
              behavior.legacyGuest
                ? {}
                : { clockSynced: hostTimeMs > 0, clockSkewMs: Date.now() - hostTimeMs };
            if (frame.type === "PREWARM") {
              prewarms.push(frame);
              const chromeReady = crngReseeded && !behavior.failPrewarm && !chromeLive;
              warmChromeBootArg = chromeReady;
              const reply: GuestPrewarmedReceipt = {
                type: "PREWARMED",
                protocol: GUEST_INIT_PROTOCOL,
                vmgenidForkCount: forkCount,
                crngReseeded,
                chromeReady,
                preattachedReady: chromeReady && behavior.preattachBlankTarget !== false,
                ...clock(frame.hostTimeMs),
              };
              sendLine(JSON.stringify(reply));
              return;
            }
            const bindReq = frame;
            lastBind = bindReq;
            const bound: GuestBoundReceipt = {
              type: "BOUND",
              protocol: GUEST_INIT_PROTOCOL,
              leaseId: bindReq.leaseId,
              generation: bindReq.generation,
              nonce: behavior.corruptBoundNonce ? "tampered-nonce" : bindReq.nonce,
              imageDigest: bindReq.imageDigest,
              engineDigest: behavior.echoImageDigestAsEngineDigest
                ? bindReq.imageDigest
                : (behavior.corruptEngineDigest ?? behavior.chromeDigest),
              engineVersion,
              runtimeInstanceId: `rt-${randomUUID().slice(0, 12)}`,
              vmgenidForkCount: forkCount,
              crngReseeded,
              nicCount: behavior.nicCount ?? configuredNicCount,
              chromeReady: behavior.chromeReady ?? true,
              chromePrewarmed: warmChromeBootArg,
              chromePid: pid + 100,
              ...clock(bindReq.hostTimeMs),
              ...(chromeLive ? { restored: true } : {}),
              ...(!chromeLive && warmChromeBootArg && behavior.preattachBlankTarget !== false
                ? {
                    preattachedTargetId: "preattached-target-1",
                    preattachedSessionId: "preattached-session-1",
                  }
                : {}),
            };
            const reply = () => {
              sendLine(JSON.stringify(bound));
              if (bound.preattachedTargetId && bound.preattachedSessionId) {
                tabs.targets[bound.preattachedTargetId] = "about:blank";
                tabs.sessions[bound.preattachedSessionId] = bound.preattachedTargetId;
              }
              chromeLive = bound.chromeReady;
            };
            stage = "cdp";
            const hook = behavior.onBind?.(instance, bindReq);
            if (!hook) return reply();
            hook.then((action) => (action === "drop" ? socket.destroy() : reply()));
            return;
          }

          // Bounded Quiet CDP framing over vsock port 5001
          const msg = JSON.parse(line) as {
            id?: number;
            method?: string;
            params?: Record<string, unknown>;
            sessionId?: string;
          };
          if (typeof msg.id !== "number" || !msg.method) return;
          cdpMethods.push(msg.method);
          cdpCalls.push({
            id: msg.id,
            method: msg.method,
            ...(msg.sessionId ? { sessionId: msg.sessionId } : {}),
          });
          if (behavior.holdCdpMethods?.includes(msg.method)) return;

          if (
            (behavior.failPreattachedSession && msg.sessionId === "preattached-session-1") ||
            (msg.sessionId !== undefined && tabs.gone.includes(msg.sessionId))
          ) {
            sendLine(
              JSON.stringify({
                id: msg.id,
                error: { code: -32001, message: "Session with given id not found." },
              }),
            );
            return;
          }

          const reply = (result: Record<string, unknown>) => {
            sendLine(JSON.stringify({ id: msg.id, result }));
          };
          const emit = (method: string, params: Record<string, unknown>, sessionId?: string) => {
            sendLine(JSON.stringify({ method, params, ...(sessionId ? { sessionId } : {}) }));
          };

          const fail = (message: string) =>
            sendLine(JSON.stringify({ id: msg.id, error: { code: -32602, message } }));
          const targetInfo = (targetId: string) => ({
            targetId,
            type: "page",
            title: "",
            url: tabs.targets[targetId] ?? "about:blank",
            attached: true,
            browserContextId: "mock-context-1",
          });
          switch (msg.method) {
            case "Target.createTarget": {
              tabs.targetCount += 1;
              const targetId = `target-${tabs.targetCount}`;
              tabs.targets[targetId] = String(msg.params?.url ?? "about:blank");
              reply({ targetId });
              break;
            }
            case "Target.attachToTarget": {
              const targetId = String(msg.params?.targetId ?? "");
              if (!(targetId in tabs.targets)) return fail("No target with given id found");
              tabs.sessionCount += 1;
              const sessionId = `session-${tabs.sessionCount}`;
              tabs.sessions[sessionId] = targetId;
              reply({ sessionId });
              break;
            }
            case "Target.getTargetInfo": {
              const targetId =
                typeof msg.params?.targetId === "string"
                  ? msg.params.targetId
                  : msg.sessionId
                    ? tabs.sessions[msg.sessionId]
                    : undefined;
              if (!targetId || !(targetId in tabs.targets)) return fail("No target with given id found");
              reply({ targetInfo: targetInfo(targetId) });
              break;
            }
            case "Target.getTargets":
              reply({ targetInfos: Object.keys(tabs.targets).map(targetInfo) });
              break;
            case "Target.closeTarget": {
              const targetId = String(msg.params?.targetId ?? "");
              delete tabs.targets[targetId];
              for (const [sid, tid] of Object.entries(tabs.sessions)) {
                if (tid !== targetId) continue;
                delete tabs.sessions[sid];
                tabs.gone.push(sid);
              }
              reply({ success: true });
              break;
            }
            case "Page.enable":
            case "Network.enable":
            case "Fetch.enable":
              reply({});
              break;
            case "Page.getFrameTree":
              reply({ frameTree: { frame: { id: "frame-main" } } });
              break;
            case "Page.createIsolatedWorld":
              reply({ executionContextId: 7 });
              break;
            case "Page.navigate": {
              if (behavior.dropControlOnNavigate) {
                socket.destroy();
                return;
              }
              const targetUrl = String(msg.params?.url ?? "about:blank");
              currentUrl = targetUrl;
              reply({ frameId: "frame-main" });
              emit(
                "Network.requestWillBeSent",
                {
                  requestId: "req-doc-1",
                  type: "Document",
                  request: { url: targetUrl, method: "GET", headers: {} },
                },
                msg.sessionId,
              );
              emit(
                "Network.responseReceived",
                {
                  requestId: "req-doc-1",
                  response: { status: 200, headers: { "content-type": "text/html" }, mimeType: "text/html" },
                },
                msg.sessionId,
              );
              emit(
                "Network.loadingFinished",
                { requestId: "req-doc-1", encodedDataLength: 128 },
                msg.sessionId,
              );
              emit("Page.loadEventFired", { timestamp: Date.now() / 1000 }, msg.sessionId);
              break;
            }
            case "Runtime.evaluate": {
              const expr = String(msg.params?.expression ?? "");
              let val: unknown = "ok";
              if (expr.includes("navigator.userAgent")) {
                val = {
                  userAgent: `Mozilla/5.0 (X11; Linux x86_64) Chrome/${engineVersion}`,
                  locale: "en-US",
                  timeZone: "UTC",
                };
              } else if (expr.includes("location.href")) {
                val = currentUrl;
              } else if (expr.includes("querySelector")) {
                val = "mock-microvm-dom-ok";
              }
              reply({ result: { type: typeof val, value: val } });
              break;
            }
            case "Page.captureScreenshot":
              reply({ data: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64") });
              break;
            default:
              reply({});
              break;
          }
        };

        socket.on("data", (chunk: Buffer) => {
          buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
          let nl = buf.indexOf(0x0a);
          while (nl !== -1) {
            const line = buf.subarray(0, nl).toString("utf8").replace(/\r$/, "");
            buf = buf.subarray(nl + 1);
            if (line.length > 0) handleLine(line);
            nl = buf.indexOf(0x0a);
          }
        });
      });

      vsockServer.listen(udsPath);
      await once(vsockServer, "listening");
    };

    if (existsSync(req.apiSocketPath)) {
      try {
        unlinkSync(req.apiSocketPath);
      } catch {
        // ignore
      }
    }

    const apiServer = http.createServer(async (httpReq, httpRes) => {
      const method = httpReq.method ?? "GET";
      const path = httpReq.url ?? "/";
      const rawBody = await readRequestBody(httpReq);
      let body: Record<string, unknown> | undefined;
      if (rawBody.length > 0) {
        try {
          body = JSON.parse(rawBody) as Record<string, unknown>;
        } catch {
          httpRes.writeHead(400, { "content-type": "application/json" });
          httpRes.end(JSON.stringify({ fault_message: "invalid json" }));
          return;
        }
      }
      apiCalls.push({ method, path, body });
      behavior.onApiCall?.(method, path, body);

      if (method === "GET" && path === "/version") {
        httpRes.writeHead(200, { "content-type": "application/json" });
        httpRes.end(JSON.stringify({ firecracker_version: fcVersion }));
        return;
      }
      if (method === "GET" && path === "/") {
        httpRes.writeHead(200, { "content-type": "application/json" });
        httpRes.end(JSON.stringify({ id: req.id, state: vmState, vmm_version: fcVersion }));
        return;
      }
      if (method === "PUT" && path === "/boot-source") {
        const bootArgs = typeof body?.boot_args === "string" ? body.boot_args : "";
        warmChromeBootArg =
          bootArgs.includes("BELLJAR_WARM_CHROME=1") || bootArgs.includes("belljar.warm_chrome=1");
        httpRes.writeHead(204);
        httpRes.end();
        return;
      }
      if (method === "PUT" && path === "/snapshot/create") {
        const statePath = typeof body?.snapshot_path === "string" ? body.snapshot_path : "";
        const memPath = typeof body?.mem_file_path === "string" ? body.mem_file_path : "";
        if (vmState !== "Paused" || !statePath || !memPath) {
          httpRes.writeHead(400, { "content-type": "application/json" });
          httpRes.end(JSON.stringify({ fault_message: "snapshot/create requires a paused VM and paths" }));
          return;
        }
        const state: MockSnapshotState = {
          mockSnapshot: 1,
          udsPath: configuredUdsPath,
          chromeLive,
          warmChrome: warmChromeBootArg,
          nicCount: configuredNicCount,
          tabs,
        };
        writeFileSync(statePath, JSON.stringify(state));
        // Like real guest memory: some dirty pages, mostly zero pages that hibernation compaction can drop.
        const mem = Buffer.alloc(256 * 4096);
        mem.fill(0x5a, 0, 4096);
        mem.fill(0xa5, 128 * 4096, 129 * 4096);
        writeFileSync(memPath, mem);
        // Firecracker sends VIRTIO_VSOCK_EVENT_TRANSPORT_RESET on snapshot create: every live stream dies.
        instance.closeControlSockets();
        httpRes.writeHead(204);
        httpRes.end();
        return;
      }
      if (method === "PUT" && (path === "/machine-config" || path.startsWith("/drives/"))) {
        httpRes.writeHead(204);
        httpRes.end();
        return;
      }
      if (method === "PUT" && path.startsWith("/network-interfaces/")) {
        configuredNicCount += 1;
        httpRes.writeHead(204);
        httpRes.end();
        return;
      }
      if (method === "PUT" && path === "/vsock") {
        if (typeof body?.uds_path === "string") {
          configuredUdsPath = body.uds_path;
          // Firecracker binds a relative uds_path against its own cwd (the per-VM workDir).
          activeVsockPath = resolve(req.workDir, body.uds_path);
        }
        httpRes.writeHead(204);
        httpRes.end();
        return;
      }
      if (method === "PUT" && path === "/actions") {
        if (body?.action_type === "InstanceStart") {
          if (behavior.startInstanceDelayMs && behavior.startInstanceDelayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, behavior.startInstanceDelayMs));
          }
          vmState = "Running";
          snapshotRestored = false;
          await startVsockServer(activeVsockPath);
        }
        httpRes.writeHead(204);
        httpRes.end();
        return;
      }
      if (method === "PUT" && path === "/snapshot/load") {
        const statePath = typeof body?.snapshot_path === "string" ? body.snapshot_path : "";
        const memBackend = body?.mem_backend as
          | { backend_type?: unknown; backend_path?: unknown }
          | undefined;
        const memPath = typeof memBackend?.backend_path === "string" ? memBackend.backend_path : "";
        const state =
          vmState === "Not started" &&
          existsSync(statePath) &&
          memBackend?.backend_type === "File" &&
          existsSync(memPath)
            ? parseMockSnapshotState(readFileSync(statePath, "utf8"))
            : undefined;
        if (!state) {
          httpRes.writeHead(400, { "content-type": "application/json" });
          httpRes.end(
            JSON.stringify({ fault_message: "snapshot/load requires a fresh VMM and readable files" }),
          );
          return;
        }
        configuredUdsPath = state.udsPath;
        activeVsockPath = resolve(req.workDir, state.udsPath);
        chromeLive = state.chromeLive;
        warmChromeBootArg = state.warmChrome;
        configuredNicCount = state.nicCount;
        tabs = structuredClone(state.tabs ?? tabs);
        restoredFrom = statePath;
        snapshotRestored = true;
        vmState = body?.resume_vm ? "Running" : "Paused";
        if (body?.resume_vm) {
          await startVsockServer(activeVsockPath);
        }
        httpRes.writeHead(204);
        httpRes.end();
        return;
      }
      if (method === "PATCH" && path === "/vm") {
        if (body?.state === "Paused") {
          vmState = "Paused";
        } else if (body?.state === "Resumed") {
          vmState = "Running";
          await startVsockServer(activeVsockPath);
        }
        httpRes.writeHead(204);
        httpRes.end();
        return;
      }

      httpRes.writeHead(404, { "content-type": "application/json" });
      httpRes.end(JSON.stringify({ fault_message: `unknown route ${method} ${path}` }));
    });

    apiServer.listen(req.apiSocketPath);
    await once(apiServer, "listening");
    behavior.onVmmCreated?.(instance);

    return {
      id: req.id,
      pid,
      apiSocketPath: req.apiSocketPath,
      vsockUdsPath: req.vsockUdsPath,
      workDir: req.workDir,
      isAlive: () => alive,
      async killAndReap() {
        killCallCount += 1;
        behavior.onKillAndReap?.(instance, killCallCount);
        if (!alive) return { exited: true };
        if (remainingRefusedExits > 0) {
          remainingRefusedExits -= 1;
          return { exited: false };
        }
        alive = false;
        instance.closeControlSockets();
        const vsockToClose = vsockServer;
        await Promise.all([
          new Promise<void>((resolve) => apiServer.close(() => resolve())),
          vsockToClose
            ? new Promise<void>((resolve) => vsockToClose.close(() => resolve()))
            : Promise.resolve(),
        ]);
        for (const p of [req.apiSocketPath, activeVsockPath]) {
          if (existsSync(p)) {
            try {
              unlinkSync(p);
            } catch {
              // ignore
            }
          }
        }
        return { exited: true };
      },
    };
  };
}
