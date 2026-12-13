// SPDX-License-Identifier: Apache-2.0
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, unlinkSync } from "node:fs";
import net from "node:net";
import type { RenderProfile } from "@belljar/contracts";
import type { CdpTransport } from "@belljar/engine";
import type * as GuestMessages from "./guest-messages.ts";
import {
  dialVsockPort5001Once,
  GUEST_INIT_PROTOCOL,
  GuestRebindError,
  type LineBufferedSocket,
  VmgenidReseedError,
  VSOCK_EGRESS_PORT,
} from "./vsock-transport.ts";

export type {
  GuestBindRequest,
  GuestBoundReceipt,
  GuestErrorFrame,
  GuestPrewarmedReceipt,
  GuestPrewarmRequest,
  GuestReadyMessage,
} from "./guest-messages.ts";
export { GUEST_INIT_PROTOCOL, GuestRebindError } from "./vsock-transport.ts";

export interface VsockControlSession {
  readonly ready: GuestMessages.GuestReadyMessage;
  readonly vsockAck: string;
  readonly handshakeMs: number;
  bind(params: {
    leaseId: string;
    generation: number;
    imageDigest: string;
    expectedChromeDigest: string;
    policyDigest: string;
    requireVmgenidReseed: boolean;
    renderProfile: RenderProfile;
    userAgent?: string;
    chromeScreenInfo?: string;
    chromeWindowSize?: string;
    chromeWindowPosition?: string;
    chromeLocale?: string;
    chromeAcceptLanguages?: string;
    chromeTimeZone?: string;
    expectedNicCount?: number;
    timeoutMs: number;
  }): Promise<{ bound: GuestMessages.GuestBoundReceipt; transport: CdpTransport; rebindMs: number }>;
  /**
   * Warms an UNBOUND pool VM restored from the shared base snapshot. Fails closed unless the guest proves a
   * CRNG reseed and a live Chrome: that Chrome is born after the reseed, so no tenant shares RNG state.
   */
  prewarm(params: { userAgent?: string; timeoutMs: number }): Promise<GuestMessages.GuestPrewarmedReceipt>;
  close(): void;
}

export async function connectVsockControl(
  vsockUdsPath: string,
  options: {
    deadlineMs: number;
    isVmmAlive?: () => boolean;
    retryIntervalMs?: number;
    expectedNicCount?: number;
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
      );
      const handshakeMs = Math.max(1, Math.round(performance.now() - started));

      return createControlSession(ready, vsockAck, handshakeMs, buffered, expectedNicCount);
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
 * always-on host-side HostEgressBroker, completely decoupled from port 5001 control.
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

function createControlSession(
  ready: GuestMessages.GuestReadyMessage,
  vsockAck: string,
  handshakeMs: number,
  buffered: LineBufferedSocket,
  expectedNicCount: number,
): VsockControlSession {
  return {
    ready,
    vsockAck,
    handshakeMs,
    async prewarm(params) {
      const req: GuestMessages.GuestPrewarmRequest = {
        type: "PREWARM",
        protocol: GUEST_INIT_PROTOCOL,
        hostTimeMs: Date.now(),
        entropyHex: randomBytes(32).toString("hex"),
        ...(params.userAgent ? { userAgent: params.userAgent } : {}),
      };
      buffered.writeLine(JSON.stringify(req));
      const replyLine = await buffered.readLine(params.timeoutMs);
      const reply = JSON.parse(replyLine) as
        | GuestMessages.GuestPrewarmedReceipt
        | GuestMessages.GuestErrorFrame;
      const fail = (error: Error): never => {
        buffered.destroy();
        throw error;
      };
      if (reply.type === "ERROR") return fail(new GuestRebindError(reply.code, reply.message));
      if (reply.type !== "PREWARMED" || reply.protocol !== GUEST_INIT_PROTOCOL) {
        return fail(new GuestRebindError("invalid_prewarmed_frame", `expected PREWARMED, got ${replyLine}`));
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
      const req: GuestMessages.GuestBindRequest = {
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
        renderProfile: params.renderProfile,
        ...(params.userAgent ? { userAgent: params.userAgent } : {}),
        ...(params.chromeScreenInfo ? { chromeScreenInfo: params.chromeScreenInfo } : {}),
        ...(params.chromeWindowSize ? { chromeWindowSize: params.chromeWindowSize } : {}),
        ...(params.chromeWindowPosition ? { chromeWindowPosition: params.chromeWindowPosition } : {}),
        ...(params.chromeLocale ? { chromeLocale: params.chromeLocale } : {}),
        ...(params.chromeAcceptLanguages ? { chromeAcceptLanguages: params.chromeAcceptLanguages } : {}),
        ...(params.chromeTimeZone ? { chromeTimeZone: params.chromeTimeZone } : {}),
      };

      buffered.writeLine(JSON.stringify(req));
      const replyLine = await buffered.readLine(params.timeoutMs);
      const reply = JSON.parse(replyLine) as GuestMessages.GuestBoundReceipt | GuestMessages.GuestErrorFrame;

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
        throw new GuestRebindError("lease_id_mismatch", `expected ${params.leaseId}, got ${reply.leaseId}`);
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
}
