import { once } from "node:events";
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { resolve } from "node:path";
import {
  attachMockControl,
  type MockFirecrackerBehavior,
  type MockFirecrackerInstance,
  type MockGuest,
} from "./mock-guest.ts";
import type { SpawnVmmRequest, VmmProcessHandle, VmmSpawner } from "./provider-types.ts";
import type { GuestPrewarmRequest } from "./vsock-protocol.ts";
import { VSOCK_EGRESS_PORT } from "./vsock-transport.ts";

export type { MockFirecrackerBehavior, MockFirecrackerInstance };

/** Guest state the mock persists into `vmstate.bin`, mirroring what a real snapshot captures. */
interface MockSnapshotState {
  readonly mockSnapshot: 1;
  /** `uds_path` exactly as configured via `PUT /vsock` (real Firecracker stores it literally). */
  readonly udsPath: string;
  readonly nicCount: number;
}

function parseMockSnapshotState(raw: string): MockSnapshotState | undefined {
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const rec = parsed as Record<string, unknown>;
  if (rec.mockSnapshot !== 1 || typeof rec.udsPath !== "string") return undefined;
  return {
    mockSnapshot: 1,
    udsPath: rec.udsPath,
    nicCount: typeof rec.nicCount === "number" ? rec.nicCount : 0,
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

function describeMockVm(
  req: SpawnVmmRequest,
  guest: MockGuest,
  apiCalls: MockFirecrackerInstance["apiCalls"],
): MockFirecrackerInstance {
  const { pid, cdpMethods, cdpCalls, prewarms, controlSockets } = guest;
  return {
    id: req.id,
    pid,
    apiSocketPath: req.apiSocketPath,
    vsockUdsPath: req.vsockUdsPath,
    workDir: req.workDir,
    apiCalls,
    cdpMethods,
    cdpCalls,
    get state() {
      return guest.vmState;
    },
    set state(next) {
      guest.vmState = next;
    },
    get lastBind() {
      return guest.lastBind;
    },
    prewarms,
    get activeVsockPath() {
      return guest.activeVsockPath;
    },
    closeControlSockets() {
      for (const s of controlSockets) s.destroy();
      controlSockets.clear();
    },
    sendHttpOverEgressUds(targetUrl: string) {
      const egressPath = `${guest.activeVsockPath}_${VSOCK_EGRESS_PORT}`;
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
}
function createMockApi(
  guest: MockGuest,
  req: SpawnVmmRequest,
  instance: MockFirecrackerInstance,
  fcVersion: string,
  startVsockServer: (path: string) => Promise<void>,
) {
  const { behavior } = guest;
  const { apiCalls } = instance;
  return http.createServer(async (httpReq, httpRes) => {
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
      httpRes.end(JSON.stringify({ id: req.id, state: guest.vmState, vmm_version: fcVersion }));
      return;
    }
    if (method === "PUT" && path === "/boot-source") {
      const bootArgs = typeof body?.boot_args === "string" ? body.boot_args : "";
      guest.warmChromeBootArg =
        bootArgs.includes("BELLJAR_WARM_CHROME=1") || bootArgs.includes("belljar.warm_chrome=1");
      httpRes.writeHead(204);
      httpRes.end();
      return;
    }
    if (method === "PUT" && path === "/snapshot/create") {
      const statePath = typeof body?.snapshot_path === "string" ? body.snapshot_path : "";
      const memPath = typeof body?.mem_file_path === "string" ? body.mem_file_path : "";
      if (guest.vmState !== "Paused" || !statePath || !memPath) {
        httpRes.writeHead(400, { "content-type": "application/json" });
        httpRes.end(JSON.stringify({ fault_message: "snapshot/create requires a paused VM and paths" }));
        return;
      }
      const state: MockSnapshotState = {
        mockSnapshot: 1,
        udsPath: guest.configuredUdsPath,
        nicCount: guest.configuredNicCount,
      };
      writeFileSync(statePath, JSON.stringify(state));
      writeFileSync(memPath, Buffer.alloc(4096, 0x5a));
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
      guest.configuredNicCount += 1;
      httpRes.writeHead(204);
      httpRes.end();
      return;
    }
    if (method === "PUT" && path === "/vsock") {
      if (typeof body?.uds_path === "string") {
        guest.configuredUdsPath = body.uds_path;
        // Firecracker binds a relative uds_path against its own cwd (the per-VM workDir).
        guest.activeVsockPath = resolve(req.workDir, body.uds_path);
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
        guest.vmState = "Running";
        guest.snapshotRestored = false;
        await startVsockServer(guest.activeVsockPath);
      }
      httpRes.writeHead(204);
      httpRes.end();
      return;
    }
    if (method === "PUT" && path === "/snapshot/load") {
      const statePath = typeof body?.snapshot_path === "string" ? body.snapshot_path : "";
      const memBackend = body?.mem_backend as { backend_type?: unknown; backend_path?: unknown } | undefined;
      const memPath = typeof memBackend?.backend_path === "string" ? memBackend.backend_path : "";
      const state =
        guest.vmState === "Not started" &&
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
      guest.configuredUdsPath = state.udsPath;
      guest.activeVsockPath = resolve(req.workDir, state.udsPath);
      guest.warmChromeBootArg = false;
      guest.configuredNicCount = state.nicCount;
      guest.snapshotRestored = true;
      guest.vmState = body?.resume_vm ? "Running" : "Paused";
      if (body?.resume_vm) {
        await startVsockServer(guest.activeVsockPath);
      }
      httpRes.writeHead(204);
      httpRes.end();
      return;
    }
    if (method === "PATCH" && path === "/vm") {
      if (body?.state === "Paused") {
        guest.vmState = "Paused";
      } else if (body?.state === "Resumed") {
        guest.vmState = "Running";
        await startVsockServer(guest.activeVsockPath);
      }
      httpRes.writeHead(204);
      httpRes.end();
      return;
    }

    httpRes.writeHead(404, { "content-type": "application/json" });
    httpRes.end(JSON.stringify({ fault_message: `unknown route ${method} ${path}` }));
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
    let alive = true;
    let remainingRefusedExits = behavior.refuseExitCount ?? 0;
    let killCallCount = 0;
    const prewarms: GuestPrewarmRequest[] = [];
    const guest: MockGuest = {
      behavior,
      pid,
      engineVersion,
      controlSockets,
      cdpMethods,
      cdpCalls,
      prewarms,
      activeVsockPath: req.vsockUdsPath,
      configuredUdsPath: req.vsockUdsPath,
      vmState: "Not started",
      snapshotRestored: false,
      warmChromeBootArg: false,
      configuredNicCount: 0,
      currentUrl: "about:blank",
      tabs: { targets: {}, sessions: {}, gone: [], targetCount: 0, sessionCount: 0 },
    };

    const instance = describeMockVm(req, guest, apiCalls);

    const startVsockServer = async (udsPath: string) => {
      if (vsockServer) return;
      guest.activeVsockPath = udsPath;
      if (existsSync(udsPath)) {
        try {
          unlinkSync(udsPath);
        } catch {
          // ignore
        }
      }

      vsockServer = net.createServer((socket) => {
        attachMockControl(socket, guest);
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

    const apiServer = createMockApi(guest, req, instance, fcVersion, startVsockServer);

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
        for (const p of [req.apiSocketPath, guest.activeVsockPath]) {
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
