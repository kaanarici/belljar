import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, unlinkSync } from "node:fs";
import net from "node:net";
import type { RenderProfile } from "@belljar/contracts";
import { CdpConnectionClosedError, type CdpTransport } from "@belljar/engine";

export const VSOCK_CONTROL_PORT = 5001;
export const VSOCK_EGRESS_PORT = 5002;
/** Guest maintenance port: one `{"type":"DROP_CACHES"}` line per connection, answered with `CACHES_DROPPED`. */
export const VSOCK_MAINTENANCE_PORT = 5003;
export const GUEST_INIT_PROTOCOL = "belljar-guest-v1";
const MAX_CONTROL_FRAME_BYTES = 2 * 1024 * 1024;

export class VmgenidReseedError extends Error {
  readonly code = "VMGENID_RESEED_REQUIRED";
  readonly leaseId: string;
  readonly vmgenidForkCount: number;
  readonly crngReseeded: boolean;

  constructor(leaseId: string, vmgenidForkCount: number, crngReseeded: boolean, detail?: string) {
    super(
      detail ??
        `Snapshot restore for lease ${leaseId} failed VMGenID/CRNG reseed gate (forkCount=${vmgenidForkCount}, crngReseeded=${crngReseeded})`,
    );
    this.name = "VmgenidReseedError";
    this.leaseId = leaseId;
    this.vmgenidForkCount = vmgenidForkCount;
    this.crngReseeded = crngReseeded;
  }
}

export class GuestRebindError extends Error {
  readonly code = "GUEST_REBIND_FAILED";
  readonly reason: string;

  constructor(reason: string, detail: string) {
    super(`Guest rebind failed (${reason}): ${detail}`);
    this.name = "GuestRebindError";
    this.reason = reason;
  }
}

export interface GuestReadyMessage {
  type: "GUEST_READY";
  protocol: string;
  /** `RESTORED`: a snapshot clone whose live Chrome survived the vsock reset and awaits a fresh BIND. */
  state: GuestReadyState;
  vmgenidForkCount: number;
  crngReseeded: boolean;
  nicCount: number;
  chromePageCacheWarm?: boolean;
  chromePrewarmed?: boolean;
  preattachedReady?: boolean;
  restored?: boolean;
  chromeReady?: boolean;
  chromeVersion?: string;
  chromeDigest?: string;
  /** The guest understands `PREWARM` (launch a sealed Chrome on about:blank before any BIND). */
  prewarmCapable?: boolean;
}

export type GuestReadyState = "UNBOUND" | "RESTORED";

export interface GuestBindRequest {
  type: "BIND";
  protocol: string;
  leaseId: string;
  generation: number;
  nonce: string;
  imageDigest: string;
  policyDigest: string;
  hostTimeMs: number;
  entropyHex: string;
  requireVmgenidReseed: boolean;
  launchChrome: boolean;
  renderProfile: RenderProfile;
  userAgent?: string;
}

export interface GuestBoundReceipt {
  type: "BOUND";
  protocol: string;
  leaseId: string;
  generation: number;
  nonce: string;
  imageDigest: string;
  engineDigest: string;
  engineVersion: string;
  runtimeInstanceId: string;
  vmgenidForkCount: number;
  crngReseeded: boolean;
  nicCount: number;
  chromeReady: boolean;
  chromePrewarmed?: boolean;
  chromePid?: number;
  preattachedTargetId?: string;
  preattachedSessionId?: string;
  restored?: boolean;
  /** The guest wall clock agrees with `hostTimeMs` (stepped with `clock_settime` when it lagged). */
  clockSynced?: boolean;
  /** `hostTimeMs` minus the guest wall clock before any correction. */
  clockSkewMs?: number;
  /** Guest-measured Chrome fork+exec to first `Browser.getVersion` reply (absent on older guests). */
  chromeLaunchMs?: number;
}

/** Unbound-pool warmup: reseed the CRNG, set the clock, then launch Chrome on about:blank with egress sealed. */
export interface GuestPrewarmRequest {
  type: "PREWARM";
  protocol: string;
  hostTimeMs: number;
  entropyHex: string;
  userAgent?: string;
}

export interface GuestPrewarmedReceipt {
  type: "PREWARMED";
  protocol: string;
  vmgenidForkCount: number;
  crngReseeded: boolean;
  chromeReady: boolean;
  preattachedReady: boolean;
  clockSynced?: boolean;
  clockSkewMs?: number;
  /** Guest-measured Chrome launch and blank-target preattach round trips (absent on older guests). */
  chromeLaunchMs?: number;
  preattachMs?: number;
  error?: string;
}

export interface GuestErrorFrame {
  type: "ERROR";
  code: string;
  message: string;
}

class LineBufferedSocket {
  readonly socket: net.Socket;
  private buffer: Buffer = Buffer.alloc(0);
  private readonly lineQueue: string[] = [];
  private readonly waiters: Array<{
    resolve: (line: string) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];
  private closed = false;
  private closeError: Error | null = null;
  private streamHandler: ((line: string) => void) | null = null;
  private readonly closeHandlers = new Set<() => void>();

  constructor(socket: net.Socket) {
    this.socket = socket;
    socket.on("data", (chunk: Buffer) => this.onData(chunk));
    socket.on("close", () => this.onClose(new Error("vsock control connection closed")));
    socket.on("end", () => this.onClose(new Error("vsock control connection ended")));
    socket.on("error", (err) => this.onClose(err));
  }

  private onData(chunk: Buffer): void {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    if (this.buffer.length > MAX_CONTROL_FRAME_BYTES) {
      this.socket.destroy(new Error(`vsock control frame exceeded ${MAX_CONTROL_FRAME_BYTES} bytes`));
      return;
    }
    let nl = this.buffer.indexOf(0x0a);
    while (nl !== -1) {
      const line = this.buffer.subarray(0, nl).toString("utf8").replace(/\r$/, "");
      this.buffer = this.buffer.subarray(nl + 1);
      const waiter = this.waiters.shift();
      if (waiter) {
        clearTimeout(waiter.timer);
        waiter.resolve(line);
      } else if (this.streamHandler) {
        this.streamHandler(line);
      } else {
        this.lineQueue.push(line);
      }
      nl = this.buffer.indexOf(0x0a);
    }
  }

  private onClose(err: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.closeError = err;
    for (;;) {
      const waiter = this.waiters.shift();
      if (!waiter) break;
      clearTimeout(waiter.timer);
      waiter.reject(err);
    }
    for (const handler of this.closeHandlers) handler();
    this.closeHandlers.clear();
  }

  readLine(timeoutMs: number): Promise<string> {
    const queued = this.lineQueue.shift();
    if (queued !== undefined) {
      return Promise.resolve(queued);
    }
    if (this.closed) {
      return Promise.reject(this.closeError ?? new Error("vsock control closed"));
    }
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex((w) => w.resolve === resolve);
        if (idx !== -1) this.waiters.splice(idx, 1);
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for vsock line`));
      }, timeoutMs);
      this.waiters.push({ resolve, reject, timer });
    });
  }

  writeLine(line: string): void {
    if (this.closed) {
      throw new Error("vsock control socket is closed");
    }
    const byteLen = Buffer.byteLength(line, "utf8");
    if (byteLen > MAX_CONTROL_FRAME_BYTES) {
      throw new Error(`vsock control write exceeded ${MAX_CONTROL_FRAME_BYTES} bytes`);
    }
    this.socket.write(`${line}\n`);
  }

  toCdpTransport(): CdpTransport {
    return {
      send: (payload: string) => {
        this.writeLine(payload);
      },
      onMessage: (handler: (payload: string) => void) => {
        this.streamHandler = handler;
        for (;;) {
          const queued = this.lineQueue.shift();
          if (queued === undefined) break;
          if (queued.length > 0) handler(queued);
        }
      },
      onClose: (handler: () => void) => {
        if (this.closed) {
          handler();
          return;
        }
        this.closeHandlers.add(handler);
      },
      close: () => {
        this.destroy();
      },
    };
  }

  destroy(): void {
    if (!this.socket.destroyed) {
      this.socket.destroy();
    }
  }
}

/**
 * CDP transport whose vsock stream can be replaced without closing the `QuietCdpClient` on top. Firecracker
 * resets every vsock stream when it snapshots a VM, so a live source re-dials (guest answers RESTORED),
 * re-binds, and swaps the new stream in while the old one's close is suppressed.
 */
export class SwappableCdpTransport implements CdpTransport {
  private inner: CdpTransport;
  private innerClosed = false;
  private messageHandler: ((payload: string) => void) | null = null;
  private readonly closeHandlers = new Set<() => void>();
  private suspended = false;
  private closed = false;

  constructor(inner: CdpTransport) {
    this.inner = inner;
    this.watch(inner);
  }

  private watch(inner: CdpTransport): void {
    inner.onClose(() => {
      if (this.inner !== inner) return;
      this.innerClosed = true;
      if (!this.suspended) this.fireClose();
    });
  }

  private fireClose(): void {
    if (this.closed) return;
    this.closed = true;
    for (const handler of this.closeHandlers) handler();
    this.closeHandlers.clear();
  }

  send(payload: string): void {
    // A reply to anything written now would be lost in the snapshot's stream reset; fail it fast instead.
    if (this.suspended) throw new CdpConnectionClosedError("stream_swapped", "CDP stream is being swapped");
    this.inner.send(payload);
  }

  onMessage(handler: (payload: string) => void): void {
    this.messageHandler = handler;
    const inner = this.inner;
    inner.onMessage((payload) => {
      if (this.inner === inner) this.messageHandler?.(payload);
    });
  }

  onClose(handler: () => void): void {
    if (this.closed) {
      handler();
      return;
    }
    this.closeHandlers.add(handler);
  }

  close(): void {
    this.inner.close();
    this.fireClose();
  }

  /** Keeps the client open while the current stream is reset (call before pausing the VM). */
  suspend(): void {
    this.suspended = true;
  }

  /** Ends a suspension: swaps in `next`, or with no replacement closes the client if the stream died. */
  resume(next?: CdpTransport): void {
    this.suspended = false;
    if (!next) {
      if (this.innerClosed) this.fireClose();
      return;
    }
    const previous = this.inner;
    this.inner = next;
    this.innerClosed = false;
    previous.close();
    if (this.closed) {
      next.close();
      return;
    }
    this.watch(next);
    if (this.messageHandler) this.onMessage(this.messageHandler);
  }
}

export interface VsockControlSession {
  readonly ready: GuestReadyMessage;
  readonly vsockAck: string;
  readonly handshakeMs: number;
  bind(params: {
    leaseId: string;
    generation: number;
    imageDigest: string;
    expectedChromeDigest: string;
    policyDigest: string;
    requireVmgenidReseed: boolean;
    launchChrome: boolean;
    renderProfile: RenderProfile;
    userAgent?: string;
    expectedNicCount?: number;
    timeoutMs: number;
  }): Promise<{ bound: GuestBoundReceipt; transport: CdpTransport; rebindMs: number }>;
  /**
   * Warms an UNBOUND pool VM restored from the shared base snapshot. Fails closed unless the guest proves a
   * CRNG reseed and a live Chrome: that Chrome is born after the reseed, so no tenant shares RNG state.
   */
  prewarm(params: { userAgent?: string; timeoutMs: number }): Promise<GuestPrewarmedReceipt>;
  close(): void;
}

async function dialVsockPort5001Once(
  vsockUdsPath: string,
  timeoutMs: number,
  expectedNicCount: number,
  expectState: GuestReadyState,
): Promise<{ buffered: LineBufferedSocket; vsockAck: string; ready: GuestReadyMessage }> {
  const socket = net.createConnection({ path: vsockUdsPath });
  const buffered = new LineBufferedSocket(socket);

  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error(`Timed out connecting to vsock UDS ${vsockUdsPath}`));
      }, timeoutMs);
      socket.once("connect", () => {
        clearTimeout(timer);
        resolve();
      });
      socket.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    buffered.writeLine(`CONNECT ${VSOCK_CONTROL_PORT}`);
    const ackLine = await buffered.readLine(timeoutMs);
    if (!ackLine.startsWith("OK ")) {
      throw new GuestRebindError("vsock_connect_rejected", `expected "OK <port>", got "${ackLine}"`);
    }

    const readyLine = await buffered.readLine(timeoutMs);
    const parsed = JSON.parse(readyLine) as GuestReadyMessage | GuestErrorFrame;
    if (parsed.type === "ERROR") {
      throw new GuestRebindError(parsed.code, parsed.message);
    }
    if (parsed.type !== "GUEST_READY" || parsed.state !== expectState) {
      throw new GuestRebindError("invalid_ready_frame", `expected ${expectState} guest, got: ${readyLine}`);
    }
    if (expectState === "RESTORED" && parsed.chromeReady !== true) {
      throw new GuestRebindError("chrome_not_ready", "restored guest reported no live Chrome");
    }
    if (parsed.protocol !== GUEST_INIT_PROTOCOL) {
      throw new GuestRebindError(
        "protocol_mismatch",
        `expected ${GUEST_INIT_PROTOCOL}, got ${parsed.protocol}`,
      );
    }
    if (parsed.nicCount !== expectedNicCount) {
      throw new GuestRebindError(
        expectedNicCount === 0 ? "nic_present" : "nic_count_mismatch",
        expectedNicCount === 0
          ? `NIC-less invariant violated (nicCount=${parsed.nicCount})`
          : `Expected nicCount=${expectedNicCount}, got nicCount=${parsed.nicCount}`,
      );
    }
    return { buffered, vsockAck: ackLine, ready: parsed };
  } catch (error) {
    buffered.destroy();
    throw error;
  }
}

/**
 * Best-effort: asks the guest to drop its clean page cache (before a hibernation snapshot). Returns false
 * when the guest refused, failed, or predates the maintenance port; callers go on either way.
 */
export async function dropGuestPageCache(vsockUdsPath: string, timeoutMs: number): Promise<boolean> {
  const socket = net.createConnection({ path: vsockUdsPath });
  const buffered = new LineBufferedSocket(socket);
  try {
    await once(socket, "connect");
    buffered.writeLine(`CONNECT ${VSOCK_MAINTENANCE_PORT}`);
    if (!(await buffered.readLine(timeoutMs)).startsWith("OK ")) return false;
    buffered.writeLine(JSON.stringify({ type: "DROP_CACHES" }));
    const reply: unknown = JSON.parse(await buffered.readLine(timeoutMs));
    return (
      typeof reply === "object" &&
      reply !== null &&
      "type" in reply &&
      reply.type === "CACHES_DROPPED" &&
      "ok" in reply &&
      reply.ok === true
    );
  } catch {
    return false;
  } finally {
    buffered.destroy();
  }
}

export async function connectVsockControl(
  vsockUdsPath: string,
  options: {
    deadlineMs: number;
    isVmmAlive?: () => boolean;
    retryIntervalMs?: number;
    expectedNicCount?: number;
    expectState?: GuestReadyState;
  },
): Promise<VsockControlSession> {
  const started = performance.now();
  const retryIntervalMs = options.retryIntervalMs ?? 5;
  const expectedNicCount = options.expectedNicCount ?? 0;
  let lastError: unknown;

  while (Date.now() < options.deadlineMs) {
    if (options.isVmmAlive && !options.isVmmAlive()) {
      throw new GuestRebindError("vmm_exited", "Firecracker VMM exited before vsock port 5001 became ready");
    }
    const remainingMs = Math.max(25, Math.min(500, options.deadlineMs - Date.now()));
    try {
      const { buffered, vsockAck, ready } = await dialVsockPort5001Once(
        vsockUdsPath,
        remainingMs,
        expectedNicCount,
        options.expectState ?? "UNBOUND",
      );
      const handshakeMs = Math.max(1, Math.round(performance.now() - started));

      return {
        ready,
        vsockAck,
        handshakeMs,
        async prewarm(params) {
          const req: GuestPrewarmRequest = {
            type: "PREWARM",
            protocol: GUEST_INIT_PROTOCOL,
            hostTimeMs: Date.now(),
            entropyHex: randomBytes(32).toString("hex"),
            ...(params.userAgent ? { userAgent: params.userAgent } : {}),
          };
          buffered.writeLine(JSON.stringify(req));
          const replyLine = await buffered.readLine(params.timeoutMs);
          const reply = JSON.parse(replyLine) as GuestPrewarmedReceipt | GuestErrorFrame;
          const fail = (error: Error): never => {
            buffered.destroy();
            throw error;
          };
          if (reply.type === "ERROR") return fail(new GuestRebindError(reply.code, reply.message));
          if (reply.type !== "PREWARMED" || reply.protocol !== GUEST_INIT_PROTOCOL) {
            return fail(
              new GuestRebindError("invalid_prewarmed_frame", `expected PREWARMED, got ${replyLine}`),
            );
          }
          if (!reply.crngReseeded || reply.vmgenidForkCount < 1) {
            return fail(new VmgenidReseedError("prewarm", reply.vmgenidForkCount, reply.crngReseeded));
          }
          if (!reply.chromeReady) {
            return fail(
              new GuestRebindError("chrome_not_ready", `guest PREWARM failed: ${reply.error ?? "unknown"}`),
            );
          }
          return reply;
        },
        async bind(params) {
          const rebindStart = performance.now();
          const nonce = randomBytes(24).toString("hex");
          const entropyHex = randomBytes(32).toString("hex");
          const req: GuestBindRequest = {
            type: "BIND",
            protocol: GUEST_INIT_PROTOCOL,
            leaseId: params.leaseId,
            generation: params.generation,
            nonce,
            imageDigest: params.imageDigest,
            policyDigest: params.policyDigest,
            hostTimeMs: Date.now(),
            entropyHex,
            requireVmgenidReseed: params.requireVmgenidReseed,
            launchChrome: params.launchChrome,
            renderProfile: params.renderProfile,
            ...(params.userAgent ? { userAgent: params.userAgent } : {}),
          };

          buffered.writeLine(JSON.stringify(req));
          const replyLine = await buffered.readLine(params.timeoutMs);
          const reply = JSON.parse(replyLine) as GuestBoundReceipt | GuestErrorFrame;

          if (reply.type === "ERROR") {
            buffered.destroy();
            if (reply.code === "VMGENID_RESEED_REQUIRED") {
              throw new VmgenidReseedError(
                params.leaseId,
                ready.vmgenidForkCount,
                ready.crngReseeded,
                reply.message,
              );
            }
            throw new GuestRebindError(reply.code, reply.message);
          }

          if (reply.type !== "BOUND") {
            buffered.destroy();
            throw new GuestRebindError("invalid_bound_frame", `expected BOUND, got ${replyLine}`);
          }
          if (reply.protocol !== GUEST_INIT_PROTOCOL) {
            buffered.destroy();
            throw new GuestRebindError("protocol_mismatch", `guest replied protocol ${reply.protocol}`);
          }
          if (reply.leaseId !== params.leaseId) {
            buffered.destroy();
            throw new GuestRebindError(
              "lease_id_mismatch",
              `expected ${params.leaseId}, got ${reply.leaseId}`,
            );
          }
          if (reply.generation !== params.generation) {
            buffered.destroy();
            throw new GuestRebindError(
              "generation_mismatch",
              `expected generation ${params.generation}, got ${reply.generation}`,
            );
          }
          if (reply.nonce !== nonce) {
            buffered.destroy();
            throw new GuestRebindError("nonce_mismatch", "guest BOUND nonce did not match host challenge");
          }
          if (reply.imageDigest !== params.imageDigest) {
            buffered.destroy();
            throw new GuestRebindError(
              "image_digest_mismatch",
              `expected ${params.imageDigest}, got ${reply.imageDigest}`,
            );
          }
          if (reply.engineDigest !== params.expectedChromeDigest) {
            buffered.destroy();
            throw new GuestRebindError(
              "chrome_digest_mismatch",
              `expected ${params.expectedChromeDigest}, got ${reply.engineDigest}`,
            );
          }
          const bindExpectedNicCount = params.expectedNicCount ?? expectedNicCount;
          if (reply.nicCount !== bindExpectedNicCount) {
            buffered.destroy();
            throw new GuestRebindError(
              bindExpectedNicCount === 0 ? "nic_present" : "nic_count_mismatch",
              `guest reported nicCount=${reply.nicCount} (expected ${bindExpectedNicCount})`,
            );
          }
          if (params.requireVmgenidReseed && (!reply.crngReseeded || reply.vmgenidForkCount < 1)) {
            buffered.destroy();
            throw new VmgenidReseedError(params.leaseId, reply.vmgenidForkCount, reply.crngReseeded);
          }
          if (!reply.chromeReady) {
            buffered.destroy();
            throw new GuestRebindError("chrome_not_ready", "guest reported chromeReady=false after BIND");
          }

          return {
            bound: reply,
            transport: buffered.toCdpTransport(),
            rebindMs: Math.max(1, Math.round(performance.now() - rebindStart)),
          };
        },
        close() {
          buffered.destroy();
        },
      };
    } catch (error) {
      lastError = error;
      if (error instanceof GuestRebindError && error.reason !== "vsock_connect_rejected") {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, retryIntervalMs));
    }
  }

  throw new GuestRebindError(
    "vsock_ready_timeout",
    `Timed out waiting for guest port 5001 readiness at ${vsockUdsPath}: ${String(lastError)}`,
  );
}

/**
 * Independent host-side UDS listener for Firecracker guest-to-host vsock CID 2 port 5002
 * (`<vsockUdsPath>_5002`). Bridges every guest Chrome proxy connection directly into the
 * always-on host-side HostEgressBroker — completely decoupled from port 5001 control.
 */
export class VsockEgressListener {
  readonly udsPath: string;
  private readonly brokerPort: number;
  private readonly server: net.Server;
  private readonly sockets = new Set<net.Socket>();
  private unsealed = false;
  private closed = false;
  private acceptedConnections = 0;
  private rejectedSealedConnections = 0;
  private bytesBridged = 0;

  private constructor(udsPath: string, brokerPort: number) {
    this.udsPath = udsPath;
    this.brokerPort = brokerPort;
    this.server = net.createServer((guestSocket) => this.handleGuestConnection(guestSocket));
  }

  static async start(vsockBaseUdsPath: string, brokerPort: number): Promise<VsockEgressListener> {
    const udsPath = `${vsockBaseUdsPath}_${VSOCK_EGRESS_PORT}`;
    if (existsSync(udsPath)) {
      try {
        unlinkSync(udsPath);
      } catch {
        // ignore stale socket
      }
    }
    const listener = new VsockEgressListener(udsPath, brokerPort);
    listener.server.listen(udsPath);
    await once(listener.server, "listening");
    return listener;
  }

  get stats(): { acceptedConnections: number; rejectedSealedConnections: number; bytesBridged: number } {
    return {
      acceptedConnections: this.acceptedConnections,
      rejectedSealedConnections: this.rejectedSealedConnections,
      bytesBridged: this.bytesBridged,
    };
  }

  allowEgress(): void {
    if (!this.closed) {
      this.unsealed = true;
    }
  }

  seal(): void {
    this.unsealed = false;
    for (const sock of this.sockets) {
      sock.destroy();
    }
    this.sockets.clear();
  }

  private track(socket: net.Socket): void {
    this.sockets.add(socket);
    socket.once("close", () => this.sockets.delete(socket));
    socket.on("error", () => {
      // swallow teardown reset errors
    });
  }

  private handleGuestConnection(guestSocket: net.Socket): void {
    this.track(guestSocket);
    if (!this.unsealed || this.closed) {
      this.rejectedSealedConnections += 1;
      guestSocket.destroy();
      return;
    }

    this.acceptedConnections += 1;
    const brokerSocket = net.connect({ host: "127.0.0.1", port: this.brokerPort });
    this.track(brokerSocket);

    guestSocket.on("data", (chunk: Buffer) => {
      this.bytesBridged += chunk.length;
    });
    brokerSocket.on("data", (chunk: Buffer) => {
      this.bytesBridged += chunk.length;
    });

    guestSocket.pipe(brokerSocket);
    brokerSocket.pipe(guestSocket);

    guestSocket.once("close", () => {
      if (!brokerSocket.destroyed) brokerSocket.destroy();
    });
    brokerSocket.once("close", () => {
      if (!guestSocket.destroyed) guestSocket.destroy();
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.seal();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
    if (existsSync(this.udsPath)) {
      try {
        unlinkSync(this.udsPath);
      } catch {
        // ignore
      }
    }
  }
}
