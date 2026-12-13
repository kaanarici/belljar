import net from "node:net";
import type { CdpTransport } from "@belljar/engine";
import type { GuestErrorFrame, GuestReadyMessage } from "./guest-messages.ts";

export const VSOCK_CONTROL_PORT = 5001;
export const VSOCK_EGRESS_PORT = 5002;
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

export class LineBufferedSocket {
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

export async function dialVsockPort5001Once(
  vsockUdsPath: string,
  timeoutMs: number,
  expectedNicCount: number,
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
    if (parsed.type !== "GUEST_READY" || parsed.state !== "UNBOUND") {
      throw new GuestRebindError("invalid_ready_frame", `expected UNBOUND guest, got: ${readyLine}`);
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
